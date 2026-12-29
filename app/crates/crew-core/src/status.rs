//! Agent status per pane, and the one roll-up from panes to a workspace.
//!
//! ```text
//! ~/.cache/cmux-crew/pane-<key>.json
//! {"ws": "<uuid>", "surface": "<uuid>|", "session": "<id>", "state": "working",
//!  "question": {...}|null, "asked": "<text>"|null, "review": false, "at": 1792627120000,
//!  "limited": {"error": "rate_limit", "session": "<id>", "at": <ms>, "window": "five_hour"|null,
//!              "resets_at": <ms>|null, "tries": 0, "next_try": <ms>|null,
//!              "gave_up": "<why>"|null}}   only while a limit stopped it
//! ~/.cache/cmux-crew/hold-<key>     while the pane holds something a tool use releases
//! ```
//!
//! `<key>` is the pane (crew_core::ident: SEAMUX_PANE_ID), or the workspace id when a hook runs without one. A pane's hooks write only its own file, so two
//! Claudes in one workspace never clear each other's state.
//!
//! `rollup` is the only code that turns a workspace's panes into one state,
//! ranked needs_input > working > idle > ended. `write_markers` keeps the
//! workspace-level files older readers use (question-<ws>, its .json, and
//! asked-<ws>) in step with it; the hook applies the lane and the phase:
//! token from the same roll-up.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// A pane's states, ranked: the first one any pane is in is the workspace's.
pub const RANK: [&str; 4] = ["needs_input", "working", "idle", "ended"];

/// One pane's state, as its hooks last wrote it.
#[derive(Clone, Debug, PartialEq)]
pub struct Pane {
    pub ws: String,
    pub surface: String,
    pub session: String,
    /// One of `RANK` (crew-core's history states).
    pub state: String,
    /// The open AskUserQuestion: the app's record, or `{}` for an ask with
    /// no question text. None when nothing is asked.
    pub question: Option<Value>,
    /// The turn-end judgment's question, while it waits on you.
    pub asked: Option<String>,
    /// The turn ended with work nobody has reviewed (the review lane).
    pub review: bool,
    /// Milliseconds since the epoch of the last write.
    pub at: u64,
    /// Milliseconds since the epoch when `state` last changed (`update`, or
    /// `settle_interrupted` for a change no hook reports), 0
    /// when the file is older than the field: `at` moves on every write, so
    /// it can't say how long a pane has waited.
    pub since: u64,
    /// The turn was stopped by a usage limit (a StopFailure of rate_limit or
    /// billing_error), until the pane works again.
    pub limited: Option<Limited>,
    /// Background sub-agents, workflows and shells the session still runs, from
    /// Claude Code's Stop and SubagentStop payloads (background_tasks).
    pub background: Vec<Background>,
    /// The main turn ended and only background work keeps the pane working,
    /// so the silent and interrupt checks leave it alone. A prompt, an
    /// answer, a new session or the last task's finish clears it.
    pub bg_only: bool,
    /// Background tasks of the kinds that do not keep the pane working
    /// (monitors, and any kind outside BACKGROUND_KINDS), as the same Stop
    /// and SubagentStop payloads list them. Nothing else reads them as
    /// busy; a restart (crate::update) waits until there are none.
    pub idle_tasks: Vec<Background>,
    /// The session's task list as "3/5 · what is in progress" (the
    /// progress hook), shown on the pane's tab; None without a task list.
    pub progress: Option<String>,
    /// What runs in the pane, as its launch recorded it (`seamux models
    /// mark`): claude, opencode, agy or a generic harness's name. None is a
    /// pane nothing marked, which is Claude.
    pub agent: Option<String>,
    /// The model the launch asked for, for the board's tooltip.
    pub model: Option<String>,
    /// The harness and profile the pane was started on, for resume.
    pub harness: Option<String>,
    pub profile: Option<String>,
    /// Started with --ungated in a plan's root: no gate covers its edits.
    pub ungated: bool,
    /// How the pane shows its agent, as its launch marked it: "chat" for a
    /// chat pane (claude -p under seamux chat-relay), None for a terminal.
    pub view: Option<String>,
}

/// The background task types that keep a pane working: agents, which
/// finish on their own and start a main turn when they do, and shells (a
/// script, a build, a dev server), which start one the same way when they
/// end. A dev server keeps its pane working until it is stopped.
pub const BACKGROUND_KINDS: [&str; 4] = ["subagent", "workflow", "teammate", "shell"];

/// One background task, as Claude Code's background_tasks lists it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Background {
    /// Claude Code's task type: subagent, workflow, shell, monitor and so on.
    pub kind: String,
    pub id: String,
    /// The workflow's name, else the task's description, else its agent type.
    pub label: String,
    /// When this pane first saw it, in ms since the epoch.
    pub at: u64,
    /// The agents of this task stopped on a permission prompt (Claude
    /// Code's PermissionRequest, by agent_id): the sub-agent itself, or a
    /// workflow's agents. Cleared when the agent moves on.
    pub waiting: Vec<String>,
}

impl Background {
    pub fn to_json(&self) -> Value {
        let mut v = json!({"kind": self.kind, "id": self.id, "label": self.label, "at": self.at});
        if !self.waiting.is_empty() {
            v["waiting"] = json!(self.waiting);
        }
        v
    }

    pub fn from_json(v: &Value) -> Option<Background> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let id = s("id");
        let waiting = v.get("waiting").and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
        (!id.is_empty()).then(|| Background { kind: s("kind"), id, label: s("label"), at: v.get("at").and_then(Value::as_u64).unwrap_or(0), waiting })
    }

    /// The tasks (BACKGROUND_KINDS) in a hook payload's background_tasks
    /// that still run, less `except` (a SubagentStop lists its own agent as
    /// running). A task this pane already knows keeps its start; a new one
    /// starts at `now_ms`.
    pub fn from_payload(payload: &Value, except: &str, known: &[Background], now_ms: u64) -> Vec<Background> {
        Self::collect(payload, except, known, now_ms, true)
    }

    /// `from_payload` for the other kinds: the running tasks that do not
    /// keep a pane working (a monitor, and any kind Claude Code adds).
    pub fn idle_from_payload(payload: &Value, except: &str, known: &[Background], now_ms: u64) -> Vec<Background> {
        Self::collect(payload, except, known, now_ms, false)
    }

    fn collect(payload: &Value, except: &str, known: &[Background], now_ms: u64, working: bool) -> Vec<Background> {
        let Some(tasks) = payload.get("background_tasks").and_then(Value::as_array) else { return Vec::new() };
        let s = |t: &Value, k: &str| t.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        tasks.iter().filter_map(|t| {
            let id = s(t, "id");
            let status = s(t, "status");
            let kind = s(t, "type");
            if id.is_empty() || id == except || BACKGROUND_KINDS.contains(&kind.as_str()) != working
                || !(status.is_empty() || status == "running" || status == "pending") {
                return None;
            }
            let label = [s(t, "name"), s(t, "description"), s(t, "agent_type"), s(t, "type")]
                .into_iter().find(|l| !l.is_empty()).unwrap_or_default();
            let had = known.iter().find(|b| b.id == id);
            let at = had.map(|b| b.at).unwrap_or(now_ms);
            let waiting = had.map(|b| b.waiting.clone()).unwrap_or_default();
            Some(Background { kind, id, label, at, waiting })
        }).collect()
    }
}

/// Why a pane's turn stopped on a limit, and when it may go again. Times are
/// milliseconds since the epoch, as a pane's `at` is.
#[derive(Clone, Debug, PartialEq)]
pub struct Limited {
    /// Claude Code's StopFailure error: a limit (rate_limit, billing_error)
    /// or another API error (API_ERRORS: overloaded, server_error, ...).
    pub error: String,
    /// The session the limit stopped: a resume types only into it.
    pub session: String,
    pub at: u64,
    /// The window it hit (crew_core::limits::WINDOWS), None when unknown.
    pub window: Option<String>,
    /// When that window resets, None when unknown.
    pub resets_at: Option<u64>,
    /// Resumes tried so far (usage billing retries a rate_limit).
    pub tries: u32,
    /// When the next resume is due, where it is not the reset.
    pub next_try: Option<u64>,
    /// Why the app stopped trying to resume it (a refused screen, an
    /// unconfirmed resume, three tries): it waits for you.
    pub gave_up: Option<String>,
    /// What Claude Code said of the error (StopFailure's error_details).
    pub detail: Option<String>,
}

/// StopFailure's errors other than a limit, as Claude Code 2.1 names them.
pub const API_ERRORS: [&str; 11] = ["overloaded", "server_error", "unknown", "authentication_failed", "oauth_org_not_allowed",
    "account_on_hold", "verification_required", "invalid_request", "model_not_found", "max_output_tokens", "cloud_credential_error"];

/// The API errors that pass on their own (an overload, a server fault, a
/// dropped connection): the app tries the turn again by itself.
pub const RETRY_ERRORS: [&str; 3] = ["overloaded", "server_error", "unknown"];

/// An error's short name, for a row or a banner.
pub fn error_label(error: &str) -> &'static str {
    match error {
        "rate_limit" => "rate limited",
        "billing_error" => "spend limit",
        "overloaded" => "API overloaded",
        "server_error" => "API server error",
        "unknown" => "connection error",
        "authentication_failed" => "logged out",
        "oauth_org_not_allowed" => "organization not allowed",
        "account_on_hold" => "account on hold",
        "verification_required" => "verification needed",
        "invalid_request" => "request rejected",
        "model_not_found" => "model not found",
        "max_output_tokens" => "output limit",
        "cloud_credential_error" => "cloud credentials",
        _ => "API error",
    }
}

impl Limited {
    pub fn to_json(&self) -> Value {
        json!({"error": self.error, "session": self.session, "at": self.at, "window": self.window,
               "resets_at": self.resets_at, "tries": self.tries, "next_try": self.next_try, "gave_up": self.gave_up,
               "detail": self.detail})
    }

    pub fn from_json(v: &Value) -> Option<Limited> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        Some(Limited {
            error: s("error").filter(|e| !e.is_empty())?,
            session: s("session").unwrap_or_default(),
            at: v.get("at").and_then(Value::as_u64).unwrap_or(0),
            window: s("window"),
            resets_at: v.get("resets_at").and_then(Value::as_u64),
            tries: v.get("tries").and_then(Value::as_u64).unwrap_or(0) as u32,
            next_try: v.get("next_try").and_then(Value::as_u64),
            gave_up: s("gave_up"),
            detail: s("detail"),
        })
    }
}

impl Pane {
    pub fn new(ws: &str, surface: &str) -> Pane {
        Pane {
            ws: ws.to_string(),
            surface: surface.to_string(),
            session: String::new(),
            state: "idle".into(),
            question: None,
            asked: None,
            review: false,
            at: 0,
            since: 0,
            limited: None,
            background: Vec::new(),
            bg_only: false,
            idle_tasks: Vec::new(),
            progress: None,
            agent: None,
            model: None,
            harness: None,
            profile: None,
            ungated: false,
            view: None,
        }
    }

    /// A chat pane: its Claude runs under chat-relay, and its screen is the
    /// relay's log, not Claude's TUI.
    pub fn is_chat(&self) -> bool {
        self.view.as_deref() == Some("chat")
    }

    /// The file's key: the surface, else the workspace.
    pub fn key(&self) -> &str {
        key(&self.ws, &self.surface)
    }

    /// Whether a tool use in this pane has something to release: pretool's
    /// hot path tests the hold marker this keeps. A limit stop is one: the
    /// pane at work again is no longer stopped.
    pub fn holds(&self) -> bool {
        self.state == "needs_input" || self.review || self.asked.is_some() || self.limited.is_some() || self.waiting()
    }

    /// A background agent of this pane is stopped on a permission prompt.
    pub fn waiting(&self) -> bool {
        self.background.iter().any(|b| !b.waiting.is_empty())
    }

    /// Mark (or clear) `agent` as stopped on a permission prompt: on its own
    /// entry, else on the one workflow entry it may belong to. True when
    /// something changed.
    pub fn mark_waiting(&mut self, agent: &str, on: bool) -> bool {
        self.mark_waiting_in(agent, on, true)
    }

    /// mark_waiting, with `workflow_ok` false when `agent` is known not to
    /// be a workflow's (a foreground sub-agent's prompt is the main
    /// terminal's, not a workflow's).
    pub fn mark_waiting_in(&mut self, agent: &str, on: bool, workflow_ok: bool) -> bool {
        if agent.is_empty() {
            return false;
        }
        if !on {
            let mut changed = false;
            for b in self.background.iter_mut() {
                let n = b.waiting.len();
                b.waiting.retain(|a| a != agent);
                changed |= b.waiting.len() != n;
            }
            return changed;
        }
        let i = self.background.iter().position(|b| b.id == agent)
            .or_else(|| {
                let flows: Vec<usize> = self.background.iter().enumerate().filter(|(_, b)| b.kind == "workflow").map(|(i, _)| i).collect();
                (workflow_ok && flows.len() == 1).then(|| flows[0])
            });
        match i {
            Some(i) if !self.background[i].waiting.iter().any(|a| a == agent) => {
                self.background[i].waiting.push(agent.to_string());
                true
            }
            _ => false,
        }
    }

    /// The file's JSON. `limited`, `background` and `bg_only` are written
    /// only while set, so a pane without them reads as it always did.
    pub fn to_json(&self) -> Value {
        let mut v = json!({"ws": self.ws, "surface": self.surface, "session": self.session, "state": self.state,
               "question": self.question, "asked": self.asked, "review": self.review, "at": self.at});
        if self.since > 0 {
            v["since"] = json!(self.since);
        }
        if let Some(l) = &self.limited {
            v["limited"] = l.to_json();
        }
        if !self.background.is_empty() {
            v["background"] = Value::Array(self.background.iter().map(Background::to_json).collect());
        }
        if self.bg_only {
            v["bg_only"] = Value::Bool(true);
        }
        if !self.idle_tasks.is_empty() {
            v["idle_tasks"] = Value::Array(self.idle_tasks.iter().map(Background::to_json).collect());
        }
        if let Some(p) = &self.progress {
            v["progress"] = Value::String(p.clone());
        }
        for (k, x) in [("agent", &self.agent), ("model", &self.model), ("harness", &self.harness), ("profile", &self.profile), ("view", &self.view)] {
            if let Some(x) = x {
                v[k] = Value::String(x.clone());
            }
        }
        if self.ungated {
            v["ungated"] = Value::Bool(true);
        }

        v
    }

    pub fn from_json(v: &Value) -> Option<Pane> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        let state = s("state").filter(|st| RANK.contains(&st.as_str()))?;
        Some(Pane {
            ws: s("ws").filter(|w| !w.is_empty())?,
            surface: s("surface").unwrap_or_default(),
            session: s("session").unwrap_or_default(),
            state,
            question: v.get("question").filter(|q| q.is_object()).cloned(),
            asked: s("asked"),
            review: v.get("review").and_then(Value::as_bool).unwrap_or(false),
            at: v.get("at").and_then(Value::as_u64).unwrap_or(0),
            since: v.get("since").and_then(Value::as_u64).unwrap_or(0),
            limited: v.get("limited").and_then(Limited::from_json),
            background: v.get("background").and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Background::from_json).collect()).unwrap_or_default(),
            bg_only: v.get("bg_only").and_then(Value::as_bool).unwrap_or(false),
            idle_tasks: v.get("idle_tasks").and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Background::from_json).collect()).unwrap_or_default(),
            progress: s("progress").filter(|p| !p.is_empty()),
            agent: s("agent").filter(|x| !x.is_empty()),
            model: s("model").filter(|x| !x.is_empty()),
            harness: s("harness").filter(|x| !x.is_empty()),
            profile: s("profile").filter(|x| !x.is_empty()),
            ungated: v.get("ungated").and_then(Value::as_bool).unwrap_or(false),
            view: s("view").filter(|x| !x.is_empty()),
        })
    }
}

/// A pane's file key: its surface, or its workspace without one.
pub fn key<'a>(ws: &'a str, surface: &'a str) -> &'a str {
    if surface.is_empty() {
        ws
    } else {
        surface
    }
}

pub fn path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("pane-{key}.json"))
}

pub fn hold_path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("hold-{key}"))
}

/// The bgonly-<key> marker, kept while only background work keeps the pane
/// working (bg_only): the main turn a background finish starts fires no
/// prompt hook, so pretool's hot path hands the main agent's first tool use
/// to the binary to end it. A sub-agent's tool use passes on, as without.
pub fn bgonly_path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("bgonly-{key}"))
}

pub fn read(dir: &Path, key: &str) -> Option<Pane> {
    let text = fs::read_to_string(path(dir, key)).ok()?;
    Pane::from_json(&serde_json::from_str(&text).ok()?)
}

/// Write `text` whole: a reader never sees half a file.
fn write_whole(p: &Path, text: &str) {
    let tmp = p.with_extension(format!("tmp-{}", std::process::id()));
    if fs::write(&tmp, text).is_ok() && fs::rename(&tmp, p).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

/// The pane's file, and its hold marker beside it.
pub fn write(dir: &Path, p: &Pane) {
    let _ = fs::create_dir_all(dir);
    write_whole(&path(dir, p.key()), &format!("{}\n", p.to_json()));
    for (path, on) in [(hold_path(dir, p.key()), p.holds()), (bgonly_path(dir, p.key()), p.bg_only)] {
        if on {
            if !path.exists() {
                let _ = fs::write(&path, "");
            }
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

/// The folder pane files live in: where crew's hooks write them
/// (`${XDG_CACHE_HOME:-$HOME/.cache}/cmux-crew`). Every reader takes it from
/// here, so a set XDG_CACHE_HOME never splits writers from readers.
pub fn pane_dir() -> PathBuf {
    crate::home::xdg_cache()
}

/// A pane is gone (its surface closed): its files go.
pub fn remove(dir: &Path, key: &str) {
    let _ = fs::remove_file(path(dir, key));
    let _ = fs::remove_file(hold_path(dir, key));
    let _ = fs::remove_file(bgonly_path(dir, key));
    let _ = fs::remove_file(asleep_path(dir, key));
}

fn asleep_path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("asleep-{}", key.to_ascii_uppercase()))
}

/// The chat in this pane sleeps: its relay stopped claude and waits to start
/// it again (chat::relay's sleep). The mark names the relay's process, and
/// holds only while that runs, so one left by a crash says nothing.
pub fn asleep(dir: &Path, key: &str) -> bool {
    fs::read_to_string(asleep_path(dir, key)).ok().and_then(|t| t.trim().parse::<i32>().ok()).is_some_and(|pid| pid > 1 && unsafe { libc::kill(pid, 0) } == 0)
}

/// Mark the pane asleep under this process, or clear the mark.
pub fn set_asleep(dir: &Path, key: &str, on: bool) {
    if on {
        let _ = fs::create_dir_all(dir);
        let _ = fs::write(asleep_path(dir, key), std::process::id().to_string());
    } else {
        let _ = fs::remove_file(asleep_path(dir, key));
    }
}

/// Mark a pane file `ended` whose Claude is gone without a SessionEnd (it
/// crashed, or was killed), under the status lock, when it still is the
/// write `seen_at` and not ended: a hook that wrote since wins. The session
/// id stays, so the pane can still be resumed. True when it wrote.
pub fn end_stale(dir: &Path, key: &str, seen_at: u64) -> bool {
    let _l = lock(dir);
    end_stale_locked(dir, key, seen_at)
}

/// `end_stale` for a caller that already holds `lock(dir)` (crew-sync's
/// prune): a second flock from the same process would wait on itself.
pub fn end_stale_locked(dir: &Path, key: &str, seen_at: u64) -> bool {
    let Some(mut p) = read(dir, key) else { return false };
    if p.at != seen_at || p.state == "ended" || asleep(dir, key) {
        return false;
    }
    p.state = "ended".into();
    p.question = None;
    p.asked = None;
    p.review = false;
    p.limited = None;
    p.bg_only = false;
    write(dir, &p);
    true
}

/// Every pane file in `dir`, whichever workspace.
/// How long a working pane may go with no hook write before it reads as
/// silent: SEAMUX_SILENT_MINUTES (whole minutes, at least 1), default 10.
/// Only Stop and End move a pane out of working, so a turn that hangs
/// mid-tool would otherwise read as working forever.
pub fn silent_threshold_ms() -> u64 {
    let m = std::env::var("SEAMUX_SILENT_MINUTES").ok().and_then(|v| v.trim().parse::<u64>().ok()).filter(|m| *m >= 1).unwrap_or(10);
    m * 60_000
}

/// What a working pane past the threshold is doing, by its hook activity,
/// with how long it has been so (ms).
#[derive(Clone, Debug, PartialEq)]
pub enum Quiet {
    /// Inside one tool call (a long test, a script, a subagent): busy.
    InTool(u64),
    /// No tool in flight and nothing since: the turn may be hung.
    Silent(u64),
}

/// A pane's tool-use marks from crew's hook script: (last tool start, last
/// tool end) in ms, from the mtimes of act-<key> and done-<key>; 0 when a
/// mark is missing.
pub fn activity(dir: &Path, key: &str) -> (u64, u64) {
    let at = |name: String| {
        fs::metadata(dir.join(name)).and_then(|m| m.modified()).ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
    };
    (at(format!("act-{key}")), at(format!("done-{key}")))
}

/// The working panes quiet past `threshold_ms`, longest first. A tool that
/// started after the last tool ended (and after the pane's last write) is
/// in flight: such a pane is InTool by how long that tool has run. Any other
/// is Silent by how long since its last sign of life (a write, a tool start
/// or end). `activity` gives a pane's (tool start, tool end) marks. A pane
/// whose main turn ended while background work runs (bg_only) is busy,
/// never quiet: its sub-agents' tool use leaves no marks of its own.
pub fn quiet<'a>(panes: &'a [Pane], now_ms: u64, threshold_ms: u64, activity: &dyn Fn(&Pane) -> (u64, u64)) -> Vec<(&'a Pane, Quiet)> {
    let mut out: Vec<(&Pane, Quiet, u64)> = Vec::new();
    for p in panes.iter().filter(|p| p.state == "working" && p.at > 0 && !p.bg_only) {
        let (act, done) = activity(p);
        if act > done && act >= p.at {
            let age = now_ms.saturating_sub(act);
            if age > threshold_ms {
                out.push((p, Quiet::InTool(age), age));
            }
        } else {
            let age = now_ms.saturating_sub(p.at.max(act).max(done));
            if age > threshold_ms {
                out.push((p, Quiet::Silent(age), age));
            }
        }
    }
    out.sort_by_key(|x| std::cmp::Reverse(x.2));
    out.into_iter().map(|(p, q, _)| (p, q)).collect()
}

pub fn all(dir: &Path) -> Vec<Pane> {
    let Ok(rd) = fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<Pane> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let key = name.strip_prefix("pane-")?.strip_suffix(".json")?.to_string();
            read(dir, &key)
        })
        .collect();
    out.sort_by(|a, b| (a.at, &a.surface).cmp(&(b.at, &b.surface)));
    out
}

/// The panes of one workspace, oldest write first.
pub fn panes(dir: &Path, ws: &str) -> Vec<Pane> {
    all(dir).into_iter().filter(|p| p.ws == ws).collect()
}

/// Whether process `pid` exists (kill 0; EPERM still means it exists).
pub fn pid_alive(pid: i64) -> bool {
    if pid <= 0 || pid > i32::MAX as i64 {
        return false;
    }
    // SAFETY: signal 0 sends nothing; it only asks whether the pid exists.
    let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// What the workspace's lane should say.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane {
    /// Someone waits on you.
    Attention,
    /// A finished turn left work to review.
    Review,
    /// Nothing to pin.
    Auto,
}

/// A workspace's state, rolled up from its panes.
#[derive(Clone, Debug, PartialEq)]
pub struct Rollup {
    /// The highest-ranked pane state, or "" with no panes.
    pub state: &'static str,
    pub lane: Lane,
    /// The newest open ask's question, and the surface that asked it.
    pub question: Option<(String, Value)>,
    /// The newest turn-end question that waits on you.
    pub asked: Option<String>,
    pub panes: usize,
}

impl Rollup {
    /// The description's phase: token value, "" for none.
    pub fn phase(&self) -> &'static str {
        match self.state {
            "needs_input" => "waiting",
            "working" => "working",
            _ => "",
        }
    }

    /// Some pane is at work or waits on you.
    pub fn busy(&self) -> bool {
        matches!(self.state, "needs_input" | "working")
    }
}

/// The roll-up of these panes.
pub fn rollup_of(panes: &[Pane]) -> Rollup {
    let state = RANK.iter().find(|s| panes.iter().any(|p| p.state == **s)).copied().unwrap_or("");
    let lane = if state == "needs_input" {
        Lane::Attention
    } else if state == "working" {
        Lane::Auto
    } else if panes.iter().any(|p| p.review) {
        Lane::Review
    } else {
        Lane::Auto
    };
    let newest = |f: &dyn Fn(&Pane) -> bool| panes.iter().filter(|p| f(p)).max_by_key(|p| p.at);
    let question = newest(&|p| p.question.is_some()).map(|p| (p.surface.clone(), p.question.clone().unwrap_or(Value::Null)));
    let asked = newest(&|p| p.asked.is_some()).and_then(|p| p.asked.clone());
    Rollup { state, lane, question, asked, panes: panes.len() }
}

/// The roll-up of a workspace's pane files.
pub fn rollup(dir: &Path, ws: &str) -> Rollup {
    rollup_of(&panes(dir, ws))
}

/// The workspace-level files, in step with the roll-up: question-<ws> while
/// any pane asks, question-<ws>.json with its questions, and asked-<ws> with
/// the turn-end question. A file is rewritten only when its text changes, so
/// its mtime still says since when it waits.
pub fn write_markers(dir: &Path, ws: &str, r: &Rollup) {
    let marker = dir.join(format!("question-{ws}"));
    let qfile = dir.join(format!("question-{ws}.json"));
    match &r.question {
        Some((_, q)) => {
            if !marker.exists() {
                let _ = fs::write(&marker, "");
            }
            let has = q.get("questions").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
            if has {
                let text = format!("{q}\n");
                if fs::read_to_string(&qfile).ok().as_deref() != Some(text.as_str()) {
                    write_whole(&qfile, &text);
                }
            } else {
                let _ = fs::remove_file(&qfile);
            }
        }
        None => {
            let _ = fs::remove_file(&marker);
            let _ = fs::remove_file(&qfile);
        }
    }
    let asked = dir.join(format!("asked-{ws}"));
    match &r.asked {
        Some(text) => {
            if fs::read_to_string(&asked).ok().as_deref() != Some(text.as_str()) {
                write_whole(&asked, text);
            }
        }
        None => {
            let _ = fs::remove_file(&asked);
        }
    }
}

/// Held while a pane is changed and its workspace rolled up, so two panes'
/// hooks never write the workspace's files from stale reads.
pub struct Lock(Option<fs::File>);

impl Drop for Lock {
    fn drop(&mut self) {
        if let Some(f) = &self.0 {
            use std::os::fd::AsRawFd;
            // SAFETY: flock on a descriptor this struct owns.
            unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_UN) };
        }
    }
}

pub fn lock(dir: &Path) -> Lock {
    lock_file(dir, "panes.lock")
}

/// An exclusive lock on `dir/name`, held until the Lock drops.
pub fn lock_file(dir: &Path, name: &str) -> Lock {
    let _ = fs::create_dir_all(dir);
    let f = fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(name)).ok();
    if let Some(f) = &f {
        use std::os::fd::AsRawFd;
        // SAFETY: flock on a descriptor we just opened; it blocks until held.
        unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX) };
    }
    Lock(f)
}

/// Change the limit stop a pane file carries, under the status lock, when it
/// is still the one `seen` (the same session and stop time) and the pane is
/// still stopped: a hook that moved the pane first wins. The pane's `at` is
/// kept, so how long it has been stopped still reads true. True when it wrote.
pub fn update_limited(dir: &Path, key: &str, seen: &Limited, change: impl FnOnce(&mut Limited)) -> bool {
    let _l = lock(dir);
    let Some(mut p) = read(dir, key) else { return false };
    let Some(l) = p.limited.as_mut().filter(|l| l.session == seen.session && l.at == seen.at) else { return false };
    if p.state != "idle" {
        return false;
    }
    change(l);
    write(dir, &p);
    true
}

/// One pane changed and its workspace rolled up, under the lock: the
/// roll-up before, the roll-up after (its markers written) and the pane as
/// written. The lock covers only the files: whatever the caller does with
/// the roll-ups comes after it, so it never holds up another pane's hook.
pub fn update(dir: &Path, ws: &str, surface: &str, session: &str, now_ms: u64, change: impl FnOnce(&mut Pane)) -> (Rollup, Rollup, Pane) {
    let _l = lock(dir);
    let mut all = panes(dir, ws);
    let before = rollup_of(&all);
    let k = key(ws, surface).to_string();
    let mut pane = match all.iter().position(|p| p.key() == k) {
        Some(i) => all.remove(i),
        None => Pane::new(ws, surface),
    };
    let (was, wrote) = (pane.state.clone(), pane.at);
    change(&mut pane);
    if pane.state != was || wrote == 0 {
        pane.since = now_ms;
    } else if pane.since == 0 {
        // Its file predates the field: it has been so since then at least.
        pane.since = wrote;
    }
    if !session.is_empty() {
        pane.session = session.to_string();
    }
    pane.at = now_ms;
    write(dir, &pane);
    all.push(pane.clone());
    let after = rollup_of(&all);
    write_markers(dir, ws, &after);
    (before, after, pane)
}

// ---- interrupts ---------------------------------------------------------------
// Claude Code fires no Stop when the person presses Esc, so a pane the hooks
// left working stays working. A working pane quiet for a while is checked
// against its screen instead: Claude draws a live spinner line while a turn
// runs, and none once it stops.

/// How long a working pane must be quiet (no hook write, no tool mark) before
/// its screen is read.
pub const INTERRUPT_QUIET_MS: u64 = 30_000;

/// Whether a Claude screen shows a turn in progress. Claude Code draws a
/// spinner line, a verb with an ellipsis and then a bracket, while it works
/// ("✽ Bloviating… (34s · ↓ 1.9k tokens)", "… (thinking)", "… (running stop
/// hook)"); a finished turn's line has no ellipsis ("✻ Worked for 34s").
/// Older versions said "esc to interrupt". A false "busy" only keeps a pane
/// working, as before, so the match leans that way.
pub fn screen_busy(screen: &str) -> bool {
    screen.lines().any(|l| {
        let l = l.trim();
        if l.contains("esc to interrupt") {
            return true;
        }
        let Some(i) = l.find('…') else { return false };
        l[i + '…'.len_utf8()..].trim_start().starts_with('(')
    })
}

/// Whether a Claude screen is asking the person something: a permission
/// prompt or a question's options. Such a pane waits, it is not idle.
pub fn screen_asks(screen: &str) -> bool {
    screen.lines().any(|l| {
        let l = l.trim();
        l.starts_with("Do you want to") || l.starts_with("❯ 1.") || l.contains("Esc to cancel")
    })
}

/// Whether this pane's turn ended with no Stop: crew has it working, nothing
/// has moved for INTERRUPT_QUIET_MS, and its screen (the last lines, read
/// now) shows no turn running and asks nothing. An empty screen (a read that
/// failed) proves nothing. `activity` is the pane's (tool start, tool end).
pub fn interrupted(p: &Pane, activity: (u64, u64), screen: &str, now_ms: u64) -> bool {
    let last = p.at.max(activity.0).max(activity.1);
    // Only Claude's screen is read this way: another agent draws no spinner,
    // and a chat pane's screen is its relay's log (the relay says when a
    // turn ends).
    p.agent.as_deref().unwrap_or("claude") == "claude" && !p.is_chat()
        && p.state == "working" && p.at > 0 && !p.bg_only && now_ms.saturating_sub(last) >= INTERRUPT_QUIET_MS
        && !screen.trim().is_empty() && !screen_busy(screen) && !screen_asks(screen)
}

/// The working panes worth a screen read now: quiet past INTERRUPT_QUIET_MS.
/// A caller reads each one's screen and passes it to `settle_interrupted`.
/// A pane whose main turn already ended (bg_only) is none: no spinner is
/// expected while its sub-agents run.
pub fn interrupt_suspects(dir: &Path, now_ms: u64) -> Vec<Pane> {
    all(dir).into_iter().filter(|p| {
        let a = activity(dir, p.key());
        p.state == "working" && p.at > 0 && !p.bg_only && !p.is_chat() && now_ms.saturating_sub(p.at.max(a.0).max(a.1)) >= INTERRUPT_QUIET_MS
    }).collect()
}

/// After a screen showed a quiet pane still busy (a long tool), how long
/// until it is looked at again.
pub const INTERRUPT_RECHECK_MS: u64 = 60_000;

/// When a working pane next goes quiet enough that its screen should be read
/// for a turn ended with Esc (interrupt_suspects): the soonest, as ms since
/// the epoch. One already quiet is looked at again INTERRUPT_RECHECK_MS from
/// `now`. None while no pane works.
pub fn quiet_due(panes: &[Pane], activity: impl Fn(&str) -> (u64, u64), now_ms: u64) -> Option<u64> {
    panes
        .iter()
        .filter(|p| p.state == "working" && p.at > 0 && !p.bg_only && !p.is_chat())
        .map(|p| {
            let a = activity(p.key());
            let due = p.at.max(a.0).max(a.1) + INTERRUPT_QUIET_MS;
            if due <= now_ms { now_ms + INTERRUPT_RECHECK_MS } else { due }
        })
        .min()
}

/// Whether an agy pane waits on an approval: a tool started and has not
/// ended, and the screen shows agy's prompt. agy fires no hook while it
/// waits (docs/HARNESSES.md).
pub fn agy_waits(p: &Pane, activity: (u64, u64), screen: &str) -> bool {
    p.agent.as_deref() == Some("agy") && p.state == "working" && activity.0 > activity.1
        && screen.lines().any(|l| {
            let l = l.trim();
            l.starts_with("Requesting permission for:") || l.starts_with("Run this command?")
        })
}

/// Set `seen` to idle if it was interrupted (see `interrupted`) and nothing
/// wrote its file since it was read: a hook that moved it first wins. Under
/// the status lock; the workspace's markers follow, and the history says
/// where the idle came from (`hist`: crate::history::dir() outside tests).
/// True when it changed the pane.
pub fn settle_interrupted(dir: &Path, hist: &Path, seen: &Pane, screen: &str, now_ms: u64) -> bool {
    let k = seen.key().to_string();
    let act = activity(dir, &k);
    if agy_waits(seen, act, screen) {
        let _l = lock(dir);
        let Some(mut p) = read(dir, &k) else { return false };
        if p.state != "working" || p.at != seen.at {
            return false;
        }
        p.state = "needs_input".into();
        (p.at, p.since) = (now_ms, now_ms);
        write(dir, &p);
        write_markers(dir, &p.ws, &rollup_of(&panes(dir, &p.ws)));
        crate::history::record_in(hist, &p.ws, &p.surface, "needs_input", "approval", "agy");
        return true;
    }
    if !interrupted(seen, act, screen, now_ms) {
        return false;
    }
    let _l = lock(dir);
    let Some(mut p) = read(dir, &k) else { return false };
    if p.state != "working" || p.at != seen.at || p.bg_only {
        return false;
    }
    // Background agents outlive an interrupted turn: the main turn is over,
    // and the pane stays working on them.
    if !p.background.is_empty() {
        p.bg_only = true;
        p.at = now_ms;
        write(dir, &p);
        // The same line a Stop with background work writes: the turn is over.
        crate::history::record_in(hist, &p.ws, &p.surface, "working", "interrupt", "background");
        return true;
    }
    p.state = "idle".into();
    (p.at, p.since) = (now_ms, now_ms);
    write(dir, &p);
    let r = rollup_of(&panes(dir, &p.ws));
    write_markers(dir, &p.ws, &r);
    crate::history::record_in(hist, &p.ws, &p.surface, "idle", "interrupt", "");
    true
}

#[cfg(test)]
mod tests {
    #[test]
    fn since_moves_when_the_state_does_and_not_on_every_write() {
        let d = std::env::temp_dir().join(format!("status-since-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let set = |at: u64, state: &str| update(&d, "W1", "P1", "s1", at, |p| p.state = state.into()).2.since;
        assert_eq!((set(10, "idle"), set(20, "idle"), set(30, "needs_input"), set(40, "needs_input")), (10, 10, 30, 30));
        assert_eq!(read(&d, "P1").map(|p| (p.at, p.since)), Some((40, 30)), "the file keeps it");
        // A file from before the field: as old as its last write, at least.
        let mut p = read(&d, "P1").unwrap();
        p.since = 0;
        write(&d, &p);
        assert_eq!(set(50, "needs_input"), 40);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_pane_inside_a_long_tool_is_busy_and_one_with_none_in_flight_is_silent() {
        let pane = |s: &str, at: u64| { let mut p = Pane::new("W1", s); p.state = "working".into(); p.at = at; p };
        let panes = vec![pane("TOOL", 1_000), pane("HUNG", 1_000), pane("BUSY", 1_000), pane("FRESH", 1_000)];
        // TOOL: a test started at 2s and has not ended. HUNG: its last tool
        // ended at 3s. BUSY: a tool ended a minute ago. FRESH: no marks.
        let marks = |p: &Pane| match p.surface.as_str() {
            "TOOL" => (2_000, 1_500),
            "HUNG" => (2_500, 3_000),
            "BUSY" => (1_200_000, 1_230_000),
            _ => (0, 0),
        };
        let q = quiet(&panes, 1_290_000, 600_000, &marks);
        let of = |s: &str| q.iter().find(|(p, _)| p.surface == s).map(|(_, x)| x.clone());
        assert_eq!(of("TOOL"), Some(Quiet::InTool(1_288_000)));
        assert_eq!(of("HUNG"), Some(Quiet::Silent(1_287_000)));
        assert_eq!(of("BUSY"), None);
        assert_eq!(of("FRESH"), Some(Quiet::Silent(1_289_000)));
        // A prompt after a tool that never reported its end: that tool is not
        // in flight, so the pane is judged by its last write.
        let later = vec![pane("P", 5_000)];
        assert_eq!(quiet(&later, 700_000, 600_000, &|_| (2_000, 0)).first().map(|(_, q)| q.clone()), Some(Quiet::Silent(695_000)));
    }

    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("crew-status-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn pane(surface: &str, state: &str, at: u64) -> Pane {
        Pane { state: state.into(), at, ..Pane::new("W", surface) }
    }

    #[test]
    fn waiting_beats_working_beats_idle_beats_ended() {
        assert_eq!(rollup_of(&[]).state, "");
        assert_eq!(rollup_of(&[pane("a", "ended", 1), pane("b", "idle", 2)]).state, "idle");
        assert_eq!(rollup_of(&[pane("a", "idle", 1), pane("b", "working", 2)]).state, "working");
        let r = rollup_of(&[pane("a", "working", 3), pane("b", "needs_input", 2)]);
        assert_eq!((r.state, r.phase(), r.lane), ("needs_input", "waiting", Lane::Attention));
    }

    #[test]
    fn review_pins_only_when_nobody_works_or_waits() {
        let rev = Pane { review: true, ..pane("a", "idle", 1) };
        assert_eq!(rollup_of(std::slice::from_ref(&rev)).lane, Lane::Review);
        assert_eq!(rollup_of(&[rev.clone(), pane("b", "working", 2)]).lane, Lane::Auto);
        assert_eq!(rollup_of(&[rev, pane("b", "needs_input", 2)]).lane, Lane::Attention);
    }

    #[test]
    fn the_newest_question_is_the_workspaces() {
        let q = |t: &str| json!({"questions": [{"question": t}]});
        let a = Pane { question: Some(q("A?")), ..pane("a", "needs_input", 1) };
        let b = Pane { question: Some(q("B?")), ..pane("b", "needs_input", 5) };
        let r = rollup_of(&[a, b]);
        assert_eq!(r.question, Some(("b".into(), q("B?"))));
    }

    #[test]
    fn one_panes_stop_leaves_the_others_ask() {
        let d = tmp("two");
        let q = json!({"surface": "B", "questions": [{"question": "Which?"}]});
        update(&d, "W", "A", "sa", 1, |p| p.state = "working".into());
        update(&d, "W", "B", "sb", 2, |p| {
            p.state = "needs_input".into();
            p.question = Some(q.clone());
        });
        assert!(d.join("question-W").exists());
        let (before, after, a) = update(&d, "W", "A", "sa", 3, |p| p.state = "idle".into());
        assert_eq!(before.state, "needs_input");
        assert_eq!(after.state, "needs_input");
        assert_eq!(a.state, "idle");
        assert!(d.join("question-W").exists());
        let kept: Value = serde_json::from_str(&fs::read_to_string(d.join("question-W.json")).unwrap()).unwrap();
        assert_eq!(kept, q);
        assert!(hold_path(&d, "B").exists() && !hold_path(&d, "A").exists());
        // B answered: the workspace's question goes.
        let (_, after, _) = update(&d, "W", "B", "sb", 4, |p| {
            p.state = "working".into();
            p.question = None;
        });
        assert_eq!(after.state, "working");
        assert!(!d.join("question-W").exists() && !d.join("question-W.json").exists());
        assert!(!hold_path(&d, "B").exists());
    }

    #[test]
    fn a_limit_stop_is_kept_through_writes_and_held_until_work_resumes() {
        let d = tmp("limited");
        let lim = Limited { error: "rate_limit".into(), session: "s".into(), at: 2, window: Some("five_hour".into()),
                            resets_at: Some(9_000), tries: 0, next_try: None, gave_up: None, detail: None };
        update(&d, "W", "S", "s", 1, |p| p.state = "working".into());
        let raw: Value = serde_json::from_str(&fs::read_to_string(path(&d, "S")).unwrap()).unwrap();
        assert!(raw.get("limited").is_none(), "no limit, no field");
        update(&d, "W", "S", "s", 2, |p| { p.state = "idle".into(); p.limited = Some(lim.clone()); });
        assert!(hold_path(&d, "S").exists(), "pretool's fast path must wake to clear it");
        update(&d, "W", "S", "s", 3, |p| p.question = None);
        assert_eq!(read(&d, "S").unwrap().limited, Some(lim.clone()), "a write that does not touch it keeps it");
        assert!(update_limited(&d, "S", &lim, |l| l.next_try = Some(7)));
        let p = read(&d, "S").unwrap();
        assert_eq!((p.at, p.limited.as_ref().and_then(|l| l.next_try)), (3, Some(7)), "the pane's own time is kept");
        let other = Limited { at: 1, ..lim.clone() };
        assert!(!update_limited(&d, "S", &other, |l| l.tries = 9), "another stop than the one seen: no write");
        update(&d, "W", "S", "s", 4, |p| { p.state = "working".into(); p.limited = None; });
        assert!(read(&d, "S").unwrap().limited.is_none() && !hold_path(&d, "S").exists());
        assert!(Limited::from_json(&json!({"session": "s"})).is_none(), "no error, no limit");
    }

    #[test]
    fn markers_keep_their_mtime_while_unchanged() {
        let d = tmp("mtime");
        let r = Rollup { state: "needs_input", lane: Lane::Attention, question: None, asked: Some("Ship?".into()), panes: 1 };
        write_markers(&d, "W", &r);
        let f = d.join("asked-W");
        let then = fs::metadata(&f).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_markers(&d, "W", &r);
        assert_eq!(fs::metadata(&f).unwrap().modified().unwrap(), then);
        write_markers(&d, "W", &Rollup { asked: None, ..r });
        assert!(!f.exists());
    }

    #[test]
    fn panes_are_keyed_by_surface_else_workspace() {
        let d = tmp("keys");
        update(&d, "W", "", "s", 1, |p| p.state = "working".into());
        update(&d, "W", "S1", "s", 2, |p| p.state = "idle".into());
        update(&d, "X", "S2", "s", 3, |p| p.state = "working".into());
        assert!(path(&d, "W").exists() && path(&d, "S1").exists());
        assert_eq!(panes(&d, "W").len(), 2);
        assert_eq!(rollup(&d, "X").state, "working");
        assert_eq!(read(&d, "S1").unwrap().session, "s");
        fs::write(path(&d, "junk"), "{not json").unwrap();
        assert_eq!(all(&d).len(), 3);
    }

    #[test]
    fn a_pid_is_alive_while_its_process_runs() {
        let me = std::process::id() as i64;
        assert!(pid_alive(me) && !pid_alive(0) && !pid_alive(-1));
    }

    // The screens below are what Claude Code drew on this machine on
    // 2026-11-05: a turn running, a turn finished, a permission prompt.
    const BUSY: &str = "  ⎿  ran a thing\n\n✽ Bloviating… (34s · ↓ 1.9k tokens)\n\n────\n❯ \n────\n  ⏵⏵ auto mode on";
    const DONE: &str = "  ⎿  ran a thing\n\n✻ Worked for 34s\n\n────\n❯ \n────\n  ⏵⏵ auto mode on";
    const ASKS: &str = " Bash command\n   cargo build\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel";

    #[test]
    fn a_working_pane_is_due_a_look_once_quiet_and_again_while_it_stays_so() {
        let mut p = Pane::from_json(&serde_json::json!({"ws": "W", "surface": "S", "state": "working", "at": 1_000})).unwrap();
        let none = |_: &str| (0, 0);
        assert_eq!(quiet_due(std::slice::from_ref(&p), none, 2_000), Some(1_000 + INTERRUPT_QUIET_MS));
        assert_eq!(quiet_due(std::slice::from_ref(&p), |_| (5_000, 0), 2_000), Some(5_000 + INTERRUPT_QUIET_MS), "a tool started since");
        let late = 1_000 + INTERRUPT_QUIET_MS + 1;
        assert_eq!(quiet_due(std::slice::from_ref(&p), none, late), Some(late + INTERRUPT_RECHECK_MS), "quiet already: again later");
        p.bg_only = true;
        assert_eq!(quiet_due(std::slice::from_ref(&p), none, 2_000), None, "its main turn ended");
        p.bg_only = false;
        p.state = "idle".into();
        assert_eq!(quiet_due(&[p], none, 2_000), None);
    }

    #[test]
    fn a_screen_says_whether_a_turn_runs_or_asks() {
        assert!(screen_busy(BUSY) && !screen_busy(DONE) && !screen_busy(ASKS));
        assert!(screen_busy("  esc to interrupt"), "an older Claude's footer");
        assert!(screen_busy("✶ Thinking… (thinking)") && screen_busy("· Finishing… (running stop hook)"), "a spinner with no clock");
        assert!(!screen_busy("Thinking… about it"), "an ellipsis in prose is not the spinner");
        assert!(screen_asks(ASKS) && !screen_asks(DONE) && !screen_asks(BUSY));
    }

    #[test]
    fn only_a_quiet_working_pane_whose_screen_shows_no_turn_is_interrupted() {
        let mut p = Pane::new("W1", "S1");
        p.state = "working".into();
        p.at = 1_000;
        let later = 1_000 + INTERRUPT_QUIET_MS;
        assert!(interrupted(&p, (0, 0), DONE, later));
        assert!(!interrupted(&p, (0, 0), DONE, later - 1), "not quiet long enough");
        assert!(!interrupted(&p, (later - 5, 0), DONE, later), "a tool started since");
        assert!(!interrupted(&p, (0, 0), BUSY, later), "the spinner runs");
        assert!(!interrupted(&p, (0, 0), ASKS, later), "it asks the person");
        assert!(!interrupted(&p, (0, 0), "  \n", later), "a failed read proves nothing");
        p.state = "idle".into();
        assert!(!interrupted(&p, (0, 0), DONE, later));
    }

    #[test]
    fn settling_an_interrupt_writes_idle_unless_a_hook_moved_the_pane_first() {
        let dir = tmp("interrupt");
        let hist = dir.join("history");
        let (_, _, seen) = update(&dir, "W1", "S1", "s", 1_000, |p| p.state = "working".into());
        let now = 1_000 + INTERRUPT_QUIET_MS;
        assert_eq!(interrupt_suspects(&dir, now).len(), 1);
        // A hook wrote after the read: its word stands.
        let (_, _, moved) = update(&dir, "W1", "S1", "s", 1_500, |p| p.state = "working".into());
        assert!(!settle_interrupted(&dir, &hist, &seen, DONE, now + 600));
        assert!(settle_interrupted(&dir, &hist, &moved, DONE, now + 600));
        assert_eq!(read(&dir, "S1").unwrap().state, "idle");
        assert_eq!(rollup(&dir, "W1").state, "idle");
        let h = crate::history::read_since(&hist, 0);
        assert!(h.iter().any(|e| e.source == "interrupt" && e.state == "idle"), "{h:?}");
        assert!(interrupt_suspects(&dir, now + 600).is_empty());
    }

    fn bg(id: &str) -> Background {
        Background { kind: "subagent".into(), id: id.into(), label: "judge".into(), at: 1, ..Default::default() }
    }

    #[test]
    fn a_background_agent_on_a_permission_prompt_is_marked_and_held_until_it_moves_on() {
        let mut p = pane("S1", "working", 1);
        p.background = vec![bg("a1"), Background { kind: "workflow".into(), id: "w1".into(), label: "review".into(), at: 1, ..Default::default() }];
        assert!(!p.holds());
        assert!(p.mark_waiting("a1", true) && p.waiting() && p.holds(), "its own entry; the pane holds so its next tool use is seen");
        assert!(p.mark_waiting("x9", true), "an agent not on the list is a workflow's");
        assert_eq!(p.background[1].waiting, vec!["x9".to_string()]);
        assert_eq!(Pane::from_json(&p.to_json()), Some(p.clone()), "round-trips");
        assert!(p.mark_waiting("a1", false) && p.mark_waiting("x9", false) && !p.waiting());
        assert!(!p.mark_waiting("a1", false), "nothing left to clear");
        assert!(!p.mark_waiting_in("f1", true, false), "a foreground sub-agent's prompt is not a workflow's");
        p.bg_only = true;
        assert!(!p.holds(), "background-only is its own marker (bgonly-<key>), not a hold");
    }

    #[test]
    fn quiet_and_settle_interrupted_skip_a_pane_with_background_work() {
        // A pane whose main turn ended while two sub-agents run: no tool of
        // its own in flight and nothing written for an hour.
        let mut p = Pane::new("W1", "S1");
        p.state = "working".into();
        p.at = 1_000;
        p.background = vec![bg("a1"), bg("a2")];
        p.bg_only = true;
        let hour = 1_000 + 3_600_000;
        assert!(quiet(std::slice::from_ref(&p), hour, 600_000, &|_| (0, 0)).is_empty(), "background work is busy, not silent");
        assert!(!interrupted(&p, (0, 0), DONE, hour), "no spinner while sub-agents run");

        let dir = tmp("background");
        let hist = dir.join("history");
        let (_, _, seen) = update(&dir, "W1", "S1", "s", 1_000, |q| {
            q.state = "working".into();
            q.background = vec![bg("a1")];
            q.bg_only = true;
        });
        assert!(interrupt_suspects(&dir, hour).is_empty());
        let mut plain = seen.clone();
        plain.bg_only = false;
        assert!(!settle_interrupted(&dir, &hist, &plain, DONE, hour), "the file's own flag stands");
        assert_eq!(read(&dir, "S1").unwrap().state, "working");

        // The person's own turn runs beside the background work: Esc still
        // counts, and ends only the main turn.
        let (_, _, mine) = update(&dir, "W1", "S1", "s", 2_000, |q| q.bg_only = false);
        let later = 2_000 + INTERRUPT_QUIET_MS;
        assert!(!quiet(std::slice::from_ref(&mine), later + 600_000, 600_000, &|_| (0, 0)).is_empty(), "a turn of its own can go silent");
        assert_eq!(interrupt_suspects(&dir, later).len(), 1);
        assert!(settle_interrupted(&dir, &hist, &mine, DONE, later));
        assert!(crate::history::read_since(&hist, 0).iter().any(|e| e.state == "working" && e.detail == "background"),
            "history says the turn ended, for a held command's age");
        let after = read(&dir, "S1").unwrap();
        assert_eq!((after.state.as_str(), after.bg_only, after.background.len()), ("working", true, 1));
    }

    #[test]
    fn the_background_list_round_trips_and_reads_a_payload() {
        let mut p = pane("S1", "working", 5);
        p.background = vec![bg("a1")];
        p.bg_only = true;
        assert_eq!(Pane::from_json(&p.to_json()), Some(p.clone()));
        let none = pane("S2", "idle", 5).to_json();
        assert!(none.get("background").is_none() && none.get("bg_only").is_none(), "unset, nothing is written");

        // Stop and SubagentStop as Claude Code 2.1.319 sends them.
        let payload = serde_json::json!({"background_tasks": [
            {"id": "a1", "type": "subagent", "status": "running", "description": "judge", "agent_type": "general-purpose"},
            {"id": "w1", "type": "workflow", "status": "running", "description": "tiny", "name": "spike-wf"},
            {"id": "s1", "type": "shell", "status": "completed", "description": "ls"},
            {"id": "s2", "type": "shell", "status": "running", "description": "npm run dev"},
            {"id": "m1", "type": "monitor", "status": "running", "description": "tail"}]});
        let got = Background::from_payload(&payload, "", &[Background { at: 1, ..bg("a1") }], 99);
        let ids: Vec<(&str, &str, &str, u64)> = got.iter().map(|b| (b.kind.as_str(), b.id.as_str(), b.label.as_str(), b.at)).collect();
        assert_eq!(ids, vec![("subagent", "a1", "judge", 1), ("workflow", "w1", "spike-wf", 99), ("shell", "s2", "npm run dev", 99)],
                   "a known task keeps its start; a running shell is on it, a finished one and a monitor are not");
        assert_eq!(Background::from_payload(&payload, "a1", &[], 99).len(), 2, "a SubagentStop's own agent is left out");
        assert!(Background::from_payload(&serde_json::json!({}), "", &[], 99).is_empty());

        // The kinds that keep no pane working go on the idle list: what a
        // restart must still wait for.
        let idle = Background::idle_from_payload(&payload, "", &[], 99);
        assert_eq!(idle.iter().map(|b| (b.kind.as_str(), b.id.as_str())).collect::<Vec<_>>(), vec![("monitor", "m1")]);
        let mut q = pane("S3", "idle", 5);
        q.idle_tasks = idle;
        assert_eq!(Pane::from_json(&q.to_json()), Some(q.clone()));
        assert!(none.get("idle_tasks").is_none());

        // A sub-agent that stops with its own shell still running: Claude
        // Code (2.1.319) lists only the shell, and it keeps the pane working.
        let sub_stop = serde_json::json!({"background_tasks": [
            {"id": "a1", "type": "subagent", "status": "running", "description": "nested sleeper"},
            {"id": "b3", "type": "shell", "status": "running", "description": "Sleep in background", "command": "sleep 20"}]});
        let after = Background::from_payload(&sub_stop, "a1", &[bg("a1")], 5);
        assert_eq!(after.iter().map(|b| (b.kind.as_str(), b.id.as_str())).collect::<Vec<_>>(), vec![("shell", "b3")]);
    }

    #[test]
    fn a_panes_progress_round_trips_and_a_pane_without_one_writes_none() {
        let p = Pane { progress: Some("3/5 · Wiring the Dock".into()), ..Pane::new("W", "P") };
        let v = p.to_json();
        assert_eq!(v["progress"], "3/5 · Wiring the Dock");
        assert_eq!(Pane::from_json(&v).unwrap().progress.as_deref(), Some("3/5 · Wiring the Dock"));
        let bare = Pane::new("W", "P").to_json();
        assert!(bare.get("progress").is_none(), "an old reader sees the file it always did");
        assert_eq!(Pane::from_json(&bare).unwrap().progress, None);
    }

    #[test]
    fn a_stale_working_pane_is_ended_keeping_its_session() {
        let d = tmp("endstale");
        let p = Pane { session: "S1".into(), question: Some(json!({})), ..pane("a", "needs_input", 7) };
        write(&d, &p);
        assert!(hold_path(&d, "a").exists());
        assert!(!end_stale(&d, "a", 6), "a newer write than the one seen is left alone");
        assert!(end_stale(&d, "a", 7));
        let got = read(&d, "a").unwrap();
        assert_eq!((got.state.as_str(), got.session.as_str(), got.question.is_none()), ("ended", "S1", true));
        assert!(!hold_path(&d, "a").exists(), "an ended pane holds nothing");
        assert!(!end_stale(&d, "a", 7), "already ended");
        assert!(!end_stale(&d, "nope", 7), "no file");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn launch_fields_round_trip_and_stay_out_of_a_plain_pane() {
        let plain = Pane::new("W", "P").to_json();
        for k in ["agent", "model", "harness", "profile", "ungated", "view"] {
            assert!(plain.get(k).is_none(), "{k} written for a plain pane");
        }
        let p = Pane { agent: Some("agy".into()), model: Some("gemini-4-neon".into()), harness: Some("agy".into()), ungated: true, ..Pane::new("W", "P") };
        assert_eq!(Pane::from_json(&p.to_json()).unwrap(), p);
        let dir = std::env::temp_dir().join(format!("sx-status-launch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        write(&dir, &p);
        let (_, _, after) = update(&dir, "W", "P", "S1", 9, |q| q.state = "working".into());
        assert_eq!((after.agent.as_deref(), after.ungated, after.session.as_str()), (Some("agy"), true, "S1"), "a hook's update keeps what the launch marked");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_chat_pane_round_trips_and_is_never_settled_from_its_screen() {
        let mut p = Pane { view: Some("chat".into()), ..Pane::new("W", "C") };
        assert!(p.is_chat());
        assert_eq!(Pane::from_json(&p.to_json()).unwrap(), p);
        p.state = "working".into();
        p.at = 1;
        // A quiet chat pane whose screen (the relay's log) shows no spinner.
        assert!(!interrupted(&p, (0, 0), "21:04 #16 turn end Completed (completed)", INTERRUPT_QUIET_MS + 10));
        let d = std::env::temp_dir().join(format!("sx-status-chat-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        write(&d, &p);
        assert!(interrupt_suspects(&d, INTERRUPT_QUIET_MS + 10).is_empty());
        assert_eq!(quiet_due(&[p.clone()], |_| (0, 0), 5), None);
        let term = Pane { view: None, ..p };
        assert!(interrupted(&term, (0, 0), "> ", INTERRUPT_QUIET_MS + 10), "a terminal pane is still settled");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn an_agy_approval_waits_and_no_other_agent_reads_as_interrupted() {
        let d = std::env::temp_dir().join(format!("sx-status-agy-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let hist = d.join("hist");
        let mut p = Pane::new("W1", "AGY");
        p.state = "working".into();
        p.at = 1_000;
        p.agent = Some("agy".into());
        write(&d, &p);
        let prompt = "Requesting permission for:\n  touch x\nRun this command?";
        assert!(!agy_waits(&p, (0, 0), prompt), "no tool in flight");
        assert!(agy_waits(&p, (5_000, 2_000), prompt));
        assert!(!agy_waits(&p, (5_000, 2_000), "thinking"));
        let late = 10_000 + INTERRUPT_QUIET_MS;
        assert!(!interrupted(&p, (0, 0), "agy idle prompt", late), "agy draws no Claude spinner: never read as interrupted");
        let mut c = p.clone();
        c.agent = None;
        assert!(interrupted(&c, (0, 0), "agy idle prompt", late), "an unmarked pane is Claude");
        fs::write(d.join("act-AGY"), b"").unwrap();
        assert!(settle_interrupted(&d, &hist, &p, prompt, late));
        let now = read(&d, "AGY").unwrap();
        assert_eq!((now.state.as_str(), now.since), ("needs_input", late), "the wait is counted from when it was seen");
        let _ = fs::remove_dir_all(&d);
    }

}
