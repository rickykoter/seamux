//! `seamux crew-hook <event>`: the retired crew/hooks/crew-hook.sh and lib.sh in Rust.
//!
//! ```text
//! seamux crew-hook <session|pretool|prompt|ask|answered|task|notification|stop|stopfail|end>  < payload
//! ```
//!
//! Beyond the bash: `prompt` (UserPromptSubmit), `stopfail` (StopFailure: a
//! usage limit ended the turn), the state history every
//! event that changes an agent's state appends (crew-core's history), and
//! the pane's own state file (crew-core's status). An event changes only its
//! own pane's file; the workspace's lane, phase: token and question and asked
//! markers then come from the roll-up of every pane in it, so one Claude's
//! turn ending never clears another's ask. The retired bash and Python
//! copies (crew-hook.sh, lib.sh, crew-sync) keyed everything by workspace;
//! hooks_probe's two-pane cases run only under CREW_IMPL=rust (ADR 0036).
//!
//! crew/hooks/seamux-hook.sh is the hook command: it keeps pretool's
//! lane-marker test in bash, so the common tool use never starts this
//! binary, and execs it for everything else. The events write crew's own
//! files (the pane files, the markers, the history), the app's registry
//! (the workspace's title and its worktree pin) and the bash's detached
//! spawns; the app reads the rest from those files.

use std::path::{Path, PathBuf};

use crew_core::backend::tmux::TmuxBackend;
use crew_core::status::{self, Lane, Pane, Rollup};
use serde_json::Value;

use crate::pyval;
use crate::spawn;

/// What a hook knows: its workspace, its state dir, its payload.
pub struct Hook {
    pub ws: String,
    pub state: PathBuf,
    pub payload: String,
    cwd: Option<String>,
}

/// `${XDG_CACHE_HOME:-$HOME/.cache}/cmux-crew`.
pub fn state_dir() -> PathBuf {
    crew_core::home::xdg_cache()
}

/// crew_guard: with no workspace (no SEAMUX_WORKSPACE_ID) or with crew
/// disabled, a hook does nothing. None means exit 0 now.
pub fn guard() -> Option<(String, PathBuf)> {
    let ws = crew_core::ident::workspace_id()?;
    if crew_core::py::env_or("CREW_DISABLED").is_some() {
        return None;
    }
    let state = state_dir();
    if state.join("disabled").exists() {
        return None;
    }
    Some((ws, state))
}

/// `$(cat)`: stdin, trailing newlines dropped as command substitution does.
pub fn read_payload() -> String {
    use std::io::Read;
    let mut b = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut b);
    strip_newlines(&String::from_utf8_lossy(&b)).to_string()
}

pub fn strip_newlines(s: &str) -> &str {
    s.trim_end_matches('\n')
}

/// `printf '%s\n' "$out" | sed -n <n>p`: the n-th line, 1-based.
pub fn line(out: &str, n: usize) -> String {
    out.split('\n').nth(n - 1).unwrap_or("").to_string()
}

fn touch(p: &Path) {
    let _ = std::fs::OpenOptions::new().write(true).create(true).truncate(true).open(p);
}

fn mkdir(p: &Path) {
    let _ = std::fs::create_dir_all(p);
}

/// `basename "$p"`.
pub fn basename(p: &str) -> String {
    if p.is_empty() {
        return String::new();
    }
    let t = p.trim_end_matches('/');
    if t.is_empty() {
        return "/".into();
    }
    t.rsplit('/').next().unwrap_or(t).to_string()
}

/// `${branch#*/}` then the three ticket shapes, case-blind:
/// `dev/thing-proj-123` and `proj-123-thing` are "PROJ-123 · thing".
pub fn ticket_label(branch: &str) -> String {
    let rest = match branch.find('/') {
        Some(i) => &branch[i + 1..],
        None => branch,
    };
    let letters = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphabetic());
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (ticket, rest) = 'found: {
        // ^(.+)-([a-z]+-[0-9]+)$
        if let Some(d) = rest.rfind('-') {
            if let Some(l) = rest[..d].rfind('-') {
                if l > 0 && letters(&rest[l + 1..d]) && digits(&rest[d + 1..]) {
                    break 'found (&rest[l + 1..], &rest[..l]);
                }
            }
        }
        let parts: Vec<&str> = rest.splitn(3, '-').collect();
        // ^([a-z]+-[0-9]+)-(.+)$
        if parts.len() == 3 && letters(parts[0]) && digits(parts[1]) && !parts[2].is_empty() {
            break 'found (&rest[..parts[0].len() + 1 + parts[1].len()], parts[2]);
        }
        // ^([a-z]+-[0-9]+)$
        if parts.len() == 2 && letters(parts[0]) && digits(parts[1]) {
            break 'found (rest, "");
        }
        return String::new();
    };
    let ticket = ticket.to_ascii_uppercase();
    if rest.is_empty() {
        ticket
    } else {
        format!("{ticket} · {rest}")
    }
}

/// `git -C dir <args>`: stdout with trailing newlines dropped, "" on failure.
fn git(dir: &str, args: &[&str]) -> (bool, String) {
    let mut a = vec!["-C", dir];
    a.extend_from_slice(args);
    match std::process::Command::new("git").args(&a).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output() {
        Ok(o) => (o.status.success(), strip_newlines(&String::from_utf8_lossy(&o.stdout)).to_string()),
        Err(_) => (false, String::new()),
    }
}

/// The git toplevel of `dir`, or "".
pub fn toplevel(dir: &str) -> String {
    git(dir, &["rev-parse", "--show-toplevel"]).1
}

pub fn branch(dir: &str) -> String {
    git(dir, &["branch", "--show-current"]).1
}

/// A dirty tree, or commits the upstream has not seen.
fn has_unreviewed_work(dir: &str) -> bool {
    if !git(dir, &["rev-parse", "--git-dir"]).0 {
        return false;
    }
    let (_, status) = git(dir, &["status", "--porcelain"]);
    if !status.is_empty() {
        return true;
    }
    let (ok, ahead) = git(dir, &["rev-list", "--count", "@{u}..HEAD"]);
    let ahead = if ok { ahead } else { "0".into() };
    ahead.trim().parse::<i64>().unwrap_or(0) > 0
}

/// Python's str.split(): runs of whitespace, the ASCII separators included.
fn split_tokens(s: &str) -> Vec<&str> {
    s.split(|c: char| c.is_whitespace() || ('\x1c'..='\x1f').contains(&c)).filter(|t| !t.is_empty()).collect()
}

impl Hook {
    pub fn new(ws: String, state: PathBuf, payload: String) -> Hook {
        Hook { ws, state, payload, cwd: None }
    }

    /// crew_json <key>: a top-level field as Python's print would show it.
    pub fn json(&self, key: &str) -> String {
        let Ok(Value::Object(d)) = pyval::loads(&self.payload) else { return String::new() };
        match d.get(key) {
            None | Some(Value::Null) => String::new(),
            Some(v) => strip_newlines(&pyval::str_of(v)).to_string(),
        }
    }

    pub fn cwd(&mut self) -> String {
        if self.cwd.is_none() {
            let mut c = self.json("cwd");
            if c.is_empty() {
                c = std::env::var("PWD")
                    .ok()
                    .or_else(|| std::env::current_dir().ok().map(|d| d.display().to_string()))
                    .unwrap_or_default();
            }
            self.cwd = Some(c);
        }
        self.cwd.clone().unwrap_or_default()
    }

    /// crew_label: the branch's ticket, else the directory's name.
    pub fn label(&mut self) -> String {
        let cwd = self.cwd();
        let l = ticket_label(&branch(&cwd));
        if l.is_empty() {
            basename(&cwd)
        } else {
            l
        }
    }

    // ---- the workspace's lane ------------------------------------------------

    pub fn lane_marker(&self) -> PathBuf {
        self.state.join(format!("lane-{}", self.ws))
    }

    pub fn lane_set(&self) {
        mkdir(&self.state);
        touch(&self.lane_marker());
    }

    /// One line of state history for this workspace's pane (crew-core's history).
    pub fn history(&self, state: &str, detail: &str) {
        crew_core::history::record(&self.ws, &surface(), state, "hook", detail);
    }

    pub fn lane_release(&self) {
        let _ = std::fs::remove_file(self.lane_marker());
    }

    // ---- the registry --------------------------------------------------------

    /// The root: token of `dir`'s git toplevel added to the registry's
    /// description when it has none (a pin is never moved). The pane files
    /// carry the phase and crew-sync the other tokens: a hook only pins a
    /// new workspace (one write ever).
    pub fn pin(&self, dir: &str) {
        if dir.is_empty() {
            return;
        }
        let t = TmuxBackend::default();
        if let Some((_, cur)) = t.title_and_description(&self.ws) {
            if let Some(new) = pinned(&cur, dir) {
                let _ = t.set_facts(&self.ws, Some(&new), None);
            }
        }
    }

    // ---- this pane, and the workspace's roll-up -------------------------------

    /// Change this pane's state file, roll the workspace up, and set the
    /// lane marker to match. The roll-up is returned for what else the event
    /// decides.
    pub fn settle(&mut self, change: impl FnOnce(&mut Pane)) -> Rollup {
        let sid = self.json("session_id");
        self.settle_session(&sid, change)
    }

    /// `settle`, with the session id given: another harness names it its own way.
    pub fn settle_session(&mut self, sid: &str, change: impl FnOnce(&mut Pane)) -> Rollup {
        let (_, after, _pane) = status::update(&self.state, &self.ws, &surface(), sid, crew_core::history::now_ms(), change);
        self.lane_to(&after);
        after
    }

    /// The lane marker the roll-up asks for: there while the workspace
    /// needs attention or review, gone once it is back to auto.
    fn lane_to(&self, after: &Rollup) {
        match after.lane {
            Lane::Attention | Lane::Review => self.lane_set(),
            Lane::Auto => self.lane_release(),
        }
    }

    // ---- spawns --------------------------------------------------------------

    /// crew_sync_maybe: crew-sync, detached, at most once per CREW_SYNC_INTERVAL.
    fn sync_maybe(&self) {
        let stamp = self.state.join("sync-stamp");
        let now = crew_core::py::now() as i64;
        if stamp.exists() {
            let last = std::fs::read_to_string(&stamp).unwrap_or_else(|_| "0".into());
            let interval = std::env::var("CREW_SYNC_INTERVAL").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "120".into());
            // $((now - last)): an empty stamp, or a word (an unset shell
            // variable), counts as 0; anything else that is not a number is
            // an arithmetic error, and `[ -ge ]` on a bad interval fails too:
            // both return without syncing.
            let last = last.trim();
            let last = if last.is_empty()
                || (last.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                    && last.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
            {
                Ok(0)
            } else {
                last.parse::<i64>()
            };
            let (Ok(last), Ok(interval)) = (last, interval.trim().parse::<i64>()) else { return };
            if now - last < interval {
                return;
            }
        }
        mkdir(&self.state);
        let _ = std::fs::write(&stamp, now.to_string());
        let t = spawn::tool("crew-sync", &[]);
        if t.runnable() {
            let _ = spawn::detach(&t.argv, None, None);
        }
    }

    /// crew_color_ensure: crew-color assigns the worktree its colour (the
    /// app reads it from crew-color's registry).
    fn color_ensure(&self, cwd: &str) {
        if cwd.is_empty() {
            return;
        }
        let t = spawn::tool("crew-color", &["assign", cwd]);
        if t.runnable() {
            let _ = spawn::run(&t.argv, None, None);
        }
    }
}

// ---- the events ------------------------------------------------------------

/// The pane this hook runs in, as the app tells Claude Code, or "".
pub fn surface() -> String {
    crew_core::ident::pane_id()
}

/// What the app reads back to show and answer an ask:
/// `{at, surface, session_id, questions: [{question, header, multiSelect, options: [{label, description}]}]}`.
/// None when the payload carries no questions.
pub fn question_record(payload: &str, surface: &str, at_ms: u64) -> Option<Value> {
    let d: Value = serde_json::from_str(payload).ok()?;
    let qs = d.get("tool_input")?.get("questions")?.as_array()?;
    if qs.is_empty() {
        return None;
    }
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let questions: Vec<Value> = qs
        .iter()
        .map(|q| {
            let options: Vec<Value> = q
                .get("options")
                .and_then(Value::as_array)
                .map(|a| a.iter().map(|o| serde_json::json!({"label": s(o, "label"), "description": s(o, "description")})).collect())
                .unwrap_or_default();
            serde_json::json!({
                "question": s(q, "question"),
                "header": s(q, "header"),
                "multiSelect": q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                "options": options,
            })
        })
        .collect();
    Some(serde_json::json!({"at": at_ms, "surface": surface, "session_id": s(&d, "session_id"), "questions": questions}))
}

/// The "waiting for your input" reminder Claude Code sends a while after a
/// turn ends, by its type where the payload carries one, else its words.
pub fn is_idle_reminder(kind: &str, message: &str) -> bool {
    kind == "idle_prompt" || (kind.is_empty() && message.trim_start().starts_with("Claude is waiting for your input"))
}

/// `cur` with the root: token of `dir`'s git toplevel added, or None when
/// it already has one (a pin is never moved) or `dir` is not in git.
fn pinned(cur: &str, dir: &str) -> Option<String> {
    if crew_core::worktree::root_of(cur).is_some() {
        return None;
    }
    let root = toplevel(dir);
    if root.is_empty() {
        return None;
    }
    let mut toks: Vec<String> = split_tokens(cur).into_iter().map(String::from).collect();
    toks.push(crew_core::worktree::root_tok(&root));
    Some(toks.join(" "))
}

fn session(h: &mut Hook) {
    // `crew adopt` replays this event and must not leave the marker.
    if std::env::var("CREW_ADOPT").map(|v| v != "1").unwrap_or(true) {
        let sid = h.json("session_id");
        if !sid.is_empty() {
            mkdir(&h.state);
            touch(&h.state.join(format!("session-{sid}")));
        }
    }
    let cwd = h.cwd();
    // A workspace's title is sticky once set: SessionStart (which also fires
    // on /compact, subdirs, and nested invocations) only fills it in when the
    // workspace has no title yet.
    let t = TmuxBackend::default();
    if t.title_for_crew(&h.ws).is_some_and(|(title, _)| title.is_empty()) {
        let dir = basename(&cwd);
        if !dir.is_empty() {
            let _ = t.set_title(&h.ws, &dir);
        }
    }
    h.color_ensure(&cwd);
    // A new session is idle until its first prompt: it has not worked yet,
    // and a sibling pane's state stays the workspace's. A compaction also
    // fires SessionStart, often mid-turn: the pane keeps what it was.
    if h.json("source") == "compact" {
        h.settle(|_| {});
    } else {
        h.settle(|p| {
            p.state = "idle".into();
            p.question = None;
            p.asked = None;
            p.review = false;
            p.limited = None;
            p.background.clear();
            p.idle_tasks.clear();
            p.bg_only = false;
            p.progress = None;
            // Claude Code fired this, so Claude runs here now: a mark an
            // earlier agy or OpenCode launch left would make the pane show
            // and resume as that harness. A profile's mark stays; a plain
            // launch and a profile's look alike from here.
            if p.agent.as_deref().is_some_and(|a| a != "claude") || p.harness.as_deref().is_some_and(|x| x != "claude") {
                p.agent = Some("claude".into());
                p.harness = None;
                p.model = None;
                p.ungated = false;
            }
        });
        h.history("idle", "session");
    }
    // A workspace made outside the Dock form has no pin yet: the first
    // session pins it to its worktree.
    h.pin(&cwd);
}

fn stop(h: &mut Hook) -> String {
    // The end of a turn another Stop hook had held: the rest was done at its
    // first Stop, but its requests since moved the cache's clock.
    if h.json("stop_hook_active") == "True" {
        let transcript = h.json("transcript_path");
        return cache_facts(h, &transcript);
    }
    // A turn cannot end with its AskUserQuestion still open: one cancelled
    // with Esc fires no answered event, so its question goes here. The
    // turn-end judgment, spawned below, sets asked again if it finds one.
    // Only this pane's: another Claude's ask in the workspace stays.
    // Idle is written first, before any git: in a slow repo the git calls
    // below can run past the hook's timeout, and the pane must not stay
    // working because they did. The review flag follows in a second write.
    // A turn that leaves background sub-agents, a workflow or a shell
    // running keeps the pane working, with each task on its background
    // list, until a later Stop or the last SubagentStop finds none.
    let sid = h.json("session_id");
    let payload: Value = serde_json::from_str(&h.payload).unwrap_or(Value::Null);
    let now = crew_core::history::now_ms();
    let mut had_bg = false;
    let (_, _, pane) = status::update(&h.state, &h.ws, &surface(), &sid, now, |p| {
        let bg = status::Background::from_payload(&payload, "", &p.background, now);
        had_bg = !p.background.is_empty();
        p.state = if bg.is_empty() { "idle" } else { "working" }.into();
        p.bg_only = !bg.is_empty();
        p.background = bg;
        p.idle_tasks = status::Background::idle_from_payload(&payload, "", &p.idle_tasks, now);
        p.question = None;
        p.asked = None;
        p.review = false;
    });
    let running = pane.background.len();
    let cwd = h.cwd();
    let review = has_unreviewed_work(&cwd);
    let (_, after, _pane) = status::update(&h.state, &h.ws, &surface(), &sid, crew_core::history::now_ms(), |p| p.review = review);
    h.lane_to(&after);
    if running > 0 {
        h.history("working", "background");
    } else {
        // The last background task is over: the card keeps its finished
        // rows for a while from here (crew-board agents.rs).
        if had_bg {
            h.history("idle", "background-done");
        }
        h.history("idle", "stop");
    }
    h.sync_maybe();

    // TypeSafe's turn-end judgment, detached so the turn never waits on it.
    let mut transcript = None;
    let avail = spawn::tool("asked", &["available"]);
    if spawn::run(&avail.argv, Some(""), None).is_some_and(|(rc, _)| rc == 0) {
        let tp = h.json("transcript_path");
        let size = std::fs::metadata(&tp).map(|m| m.len().to_string()).unwrap_or_default();
        transcript = Some(tp);
        // A file, not a pipe: the detached job reads it as stdin. One per
        // session (two stopping at once in a workspace never share it), and
        // unlinked once the job holds it open.
        let pl = h.state.join(payload_name(&h.ws, &sid));
        mkdir(&h.state);
        // Removed whatever happens: after the job opened it, or half written.
        if std::fs::write(&pl, &h.payload).is_ok() {
            let t = spawn::tool("asked-hook", &[&size]);
            let _ = spawn::detach(&t.argv, Some(&pl), None);
        }
        let _ = std::fs::remove_file(&pl);
    }

    let transcript = transcript.filter(|t| !t.is_empty()).unwrap_or_else(|| h.json("transcript_path"));
    let out = cache_facts(h, &transcript);

    // The Artifact Log's indexer, detached.
    let t = spawn::tool("crew-artifacts", &["index"]);
    let _ = spawn::detach(&t.argv, None, None);
    out
}

/// Cache facts at a turn's end: --stop in the foreground (its stdout is the
/// hook's), the sleeper detached.
fn cache_facts(h: &mut Hook, transcript: &str) -> String {
    let sid = h.json("session_id");
    if transcript.is_empty() || sid.is_empty() {
        return String::new();
    }
    let label = h.label();
    let t = spawn::tool("cachefacts", &["--stop", transcript, &sid, &label]);
    let out = spawn::run(&t.argv, None, None).map(|(_, o)| o).unwrap_or_default();
    let t = spawn::tool("cachefacts", &["--sleep", &sid, transcript, &label]);
    let _ = spawn::detach(&t.argv, None, None);
    out
}

/// SubagentStart: a sub-agent starting is work. A pane that reads idle has a
/// turn running it did not see start (a turn a background task's finish
/// began), so it goes back to working. Any other pane is left alone, so a
/// foreground sub-agent costs no write.
fn subagent_start(h: &mut Hook) {
    let k = status::key(&h.ws, &surface()).to_string();
    if status::read(&h.state, &k).is_some_and(|p| p.state == "idle") {
        h.history("working", "subagent");
        h.settle(|p| p.state = "working".into());
    }
}

/// SubagentStop: the finished agent leaves the pane's background list. The
/// payload's background_tasks is the session's list, with this agent still
/// in it as running; an older Claude Code sends none, and the agent alone
/// goes. A workflow's own agents are not on the list (the workflow is one
/// task), so their stops change nothing. The pane stays working when the
/// last task goes: Claude Code starts a main turn on a background task's
/// finish (seen with 2.1.319), and that turn's Stop idles it. With no task
/// left, bg_only clears, so the silent check covers a turn that never comes.
fn subagent_stop(h: &mut Hook) {
    let k = status::key(&h.ws, &surface()).to_string();
    let Some(seen) = status::read(&h.state, &k) else { return };
    if seen.background.is_empty() {
        return;
    }
    let agent = h.json("agent_id");
    // A workflow's agent that stops is not waiting on a prompt any more.
    if seen.background.iter().any(|b| b.waiting.contains(&agent)) {
        h.settle(|p| {
            p.mark_waiting(&agent, false);
        });
    }
    let Some(seen) = status::read(&h.state, &k) else { return };
    let payload: Value = serde_json::from_str(&h.payload).unwrap_or(Value::Null);
    let now = crew_core::history::now_ms();
    let left = |known: &[status::Background]| -> Vec<status::Background> {
        if payload.get("background_tasks").is_some_and(Value::is_array) {
            status::Background::from_payload(&payload, &agent, known, now)
        } else {
            known.iter().filter(|b| b.id != agent).cloned().collect()
        }
    };
    let idle = |known: &[status::Background]| -> Vec<status::Background> {
        if payload.get("background_tasks").is_some_and(Value::is_array) {
            status::Background::idle_from_payload(&payload, &agent, known, now)
        } else {
            known.to_vec()
        }
    };
    if left(&seen.background) == seen.background && idle(&seen.idle_tasks) == seen.idle_tasks {
        return;
    }
    let mut done = false;
    h.settle(|p| {
        p.background = left(&p.background);
        p.idle_tasks = idle(&p.idle_tasks);
        if p.background.is_empty() {
            p.bg_only = false;
            done = true;
        }
    });
    // The last background task is over: the card keeps its finished rows
    // for a while from here (crew-board agents.rs).
    if done {
        h.history("working", "background-done");
    }
}

/// PermissionRequest (`on`) and PermissionDenied: a background agent
/// stopped on a permission prompt, and the answer it got. A sub-agent's (a
/// payload with agent_id) is marked on its task. The main agent's own prompt
/// is the Notification hook's in a terminal; a chat pane's claude sends its
/// prompts to the relay and fires no Notification, so there the main agent
/// is marked here: waiting on you, and back at work once denied (an allow
/// goes on to the tool, whose pretool marks it working).
fn permission(h: &mut Hook, on: bool) {
    let agent = h.json("agent_id");
    if agent.is_empty() {
        let k = status::key(&h.ws, &surface()).to_string();
        if status::read(&h.state, &k).is_some_and(|p| p.is_chat()) {
            let state = if on { "needs_input" } else { "working" };
            h.history(state, if on { "chat-permission" } else { "chat-denied" });
            h.settle(|p| p.state = state.into());
        }
        return;
    }
    let k = status::key(&h.ws, &surface()).to_string();
    let Some(seen) = status::read(&h.state, &k) else { return };
    // A workflow's agent keeps its transcript under subagents/workflows/:
    // only such an agent may be marked on a workflow's entry.
    let main = h.json("transcript_path");
    let flows = main.strip_suffix(".jsonl").map(|d| Path::new(d).join("subagents").join("workflows")).unwrap_or_default();
    let workflow_ok = std::fs::read_dir(&flows).into_iter().flatten().flatten()
        .any(|run| run.path().join(format!("agent-{agent}.jsonl")).exists());
    let mut probe = seen.clone();
    if !probe.mark_waiting_in(&agent, on, workflow_ok) {
        return;
    }
    h.settle(|p| {
        p.mark_waiting_in(&agent, on, workflow_ok);
    });
    if on {
        h.history("working", "agent-permission");
    }
}

/// The errors a resume can wait out: a usage limit (rate_limit) or a spend
/// limit (billing_error). The other API errors (status::API_ERRORS: an
/// overload, a server fault, a lost login) stop the pane the same way, with
/// what Claude Code said of them; the app retries the passing ones
/// (status::RETRY_ERRORS) and shows the rest on the pane. hooks.json's
/// matcher passes all of them.
pub const LIMIT_ERRORS: [&str; 2] = ["rate_limit", "billing_error"];

/// StopFailure for a limit: Claude Code fires it instead of Stop, so the pane
/// would stay working until the interrupt check read its screen. It goes idle
/// now, with `limited` saying why, for which session, and which window and
/// reset the status line's limits.json gives (none known: no reset time,
/// and nothing resumes it unattended). No git and no turn-end judgment: the
/// turn did not finish its work.
fn stopfail(h: &mut Hook) {
    let error = h.json("error");
    let api = status::API_ERRORS.contains(&error.as_str());
    if !LIMIT_ERRORS.contains(&error.as_str()) && !api {
        return;
    }
    // What Claude Code said ("Overloaded", "Connection error."), one line, short.
    let detail = Some(h.json("error_details")).filter(|d| !d.is_empty() && d != "None")
        .map(|d| d.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(160).collect::<String>());
    let sid = h.json("session_id");
    let now = crew_core::history::now_ms();
    let now_s = now / 1000;
    let cache = crew_core::limits::read(&h.state);
    let (window, resets) = if api { (None, None) } else { crew_core::limits::stopped_by(cache.as_ref(), &error, now_s) };
    let limited = status::Limited {
        error: error.clone(),
        session: sid.clone(),
        at: now,
        window: window.map(String::from),
        resets_at: resets.map(|r| r * 1000),
        tries: 0,
        next_try: None,
        gave_up: None,
        detail,
    };
    let (_, after, _pane) = status::update(&h.state, &h.ws, &surface(), &sid, now, |p| {
        p.state = "idle".into();
        p.question = None;
        p.asked = None;
        p.limited = Some(limited);
    });
    h.lane_to(&after);
    h.history("idle", "stopfail");
}

/// `crew-hook chat`: a chat pane's relay saying what its turn did, where
/// no hook of Claude Code's says it. The payload is
/// `{"session_id", "state": working|idle|failed|limited, "detail"}`:
/// working when a message goes to claude, idle when a turn was stopped
/// (Claude Code fires no Stop then), failed when it ended on an error, and
/// limited when a usage limit stopped it. A completed turn is the Stop
/// hook's, which also judges whether the turn asked something.
pub fn chat(h: &mut Hook) {
    let state = h.json("state");
    // chat turns: the relay's background list (claude -p's Stop hook never
    // has one: its turn waits for its subagents). Only the list changes.
    if state == "background" {
        let payload: Value = serde_json::from_str(&h.payload).unwrap_or(Value::Null);
        let now = crew_core::history::now_ms();
        h.settle(|p| {
            p.background = status::Background::from_payload(&payload, "", &p.background, now);
            p.idle_tasks = status::Background::idle_from_payload(&payload, "", &p.idle_tasks, now);
        });
        return;
    }
    let detail = Some(h.json("detail")).filter(|d| !d.is_empty())
        .map(|d| d.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(160).collect::<String>());
    let sid = h.json("session_id");
    let now = crew_core::history::now_ms();
    match state.as_str() {
        "working" => {
            h.history("working", "chat-sent");
            h.settle(|p| {
                p.state = "working".into();
                p.question = None;
                p.asked = None;
                p.review = false;
                p.limited = None;
                p.bg_only = false;
            });
        }
        "needs_input" => {
            h.history("needs_input", "chat-permission");
            h.settle(|p| {
                p.state = "needs_input".into();
                p.question = detail.clone().map(Value::String);
            });
        }
        "idle" | "failed" => {
            h.history("idle", if state == "idle" { "chat-stopped" } else { "chat-failed" });
            h.settle(|p| {
                p.state = "idle".into();
                p.question = None;
                p.asked = None;
            });
        }
        "limited" => {
            // StopFailure may have said it first, with the window and reset
            // the status line's limits give: that record stays.
            let cache = crew_core::limits::read(&h.state);
            let (window, resets) = crew_core::limits::stopped_by(cache.as_ref(), "rate_limit", now / 1000);
            h.history("idle", "chat-limited");
            h.settle(|p| {
                p.state = "idle".into();
                p.question = None;
                p.asked = None;
                if p.limited.as_ref().is_none_or(|l| l.session != sid) {
                    p.limited = Some(status::Limited {
                        error: "rate_limit".into(),
                        session: sid.clone(),
                        at: now,
                        window: window.map(String::from),
                        resets_at: resets.map(|r| r * 1000),
                        tries: 0,
                        next_try: None,
                        gave_up: None,
                        detail,
                    });
                }
            });
        }
        _ => {}
    }
}

/// pretool, past seamux-hook.sh's hold test: this pane is at work again, so
/// what it held (a wait, a turn-end ask, the review lane) is released, and
/// the workspace's lane and phase follow the roll-up. A sibling pane that
/// still waits keeps the workspace waiting.
fn pretool() -> i32 {
    // seamux-hook.sh passes the payload only when it names agent_id: a tool
    // use inside a subagent leaves the main agent's hold alone. A background
    // agent that was stopped on a permission prompt is moving again: its
    // mark goes (the pane holds while one waits, so this call is seen).
    let payload = read_payload();
    if from_subagent(&payload) {
        let agent = serde_json::from_str::<Value>(&payload).ok()
            .and_then(|v| v.get("agent_id").and_then(Value::as_str).map(str::to_string)).unwrap_or_default();
        let state = state_dir();
        let ws = crew_core::ident::workspace_id().unwrap_or_else(|| "none".into());
        let k = status::key(&ws, &surface()).to_string();
        if status::read(&state, &k).is_some_and(|p| p.background.iter().any(|b| b.waiting.contains(&agent))) {
            let _ = status::update(&state, &ws, &surface(), "", crew_core::history::now_ms(), |p| {
                p.mark_waiting(&agent, false);
            });
        }
        return 0;
    }
    let state = state_dir();
    let ws = crew_core::ident::workspace_id().unwrap_or_else(|| "none".into());
    let (_, after, _pane) = status::update(&state, &ws, &surface(), "", crew_core::history::now_ms(), |p| {
        p.state = "working".into();
        p.asked = None;
        p.review = false;
        p.limited = None;
        p.bg_only = false;
    });
    // The files are in step; the lane marker goes when nothing in the
    // workspace pins it.
    if after.lane == Lane::Auto {
        let _ = std::fs::remove_file(state.join(format!("lane-{ws}")));
    }
    0
}

/// Whether a hook payload came from inside a subagent: Claude Code sets a
/// top-level agent_id only there (a main thread started with --agent has
/// agent_type alone). An agent_id inside tool_input does not count.
fn from_subagent(payload: &str) -> bool {
    serde_json::from_str::<Value>(payload)
        .ok()
        .and_then(|v| v.get("agent_id").and_then(Value::as_str).map(|s| !s.is_empty()))
        .unwrap_or(false)
}

pub fn main(args: &[String]) -> i32 {
    use std::io::Write;
    let event = args.first().map(String::as_str).unwrap_or("");
    // Another harness's event (agy's hooks, OpenCode's watcher).
    if event == "--agent" {
        return crate::agents::main(&args[1..]);
    }
    if event == "pretool" {
        return pretool();
    }
    // The plugin's options, before the guard: they are this machine's
    // whether or not this session is in a workspace. Never stdin, never stdout.
    if event == "session" && crew_core::py::env_or("CLAUDE_PLUGIN_ROOT").is_some() {
        let t = spawn::tool("options", &[]);
        let _ = spawn::run(&t.argv, None, None);
    }
    let Some((ws, state)) = guard() else { return 0 };
    let mut h = Hook::new(ws, state, read_payload());
    let out = match event {
        "session" => {
            session(&mut h);
            String::new()
        }
        "task" => {
            let progress = crate::progress::publish(&h);
            h.settle(|p| {
                p.state = "working".into();
                // No task list any more clears the tab's count.
                p.progress = progress;
            });
            String::new()
        }
        "ask" => {
            // The app's record of the questions; `{}` still marks an ask.
            let rec = question_record(&h.payload, &surface(), crew_core::history::now_ms()).unwrap_or_else(|| serde_json::json!({}));
            h.history("needs_input", "ask");
            h.settle(|p| {
                p.state = "needs_input".into();
                p.question = Some(rec);
            });
            String::new()
        }
        "answered" => {
            h.history("working", "answered");
            h.settle(|p| {
                p.state = "working".into();
                p.question = None;
                p.bg_only = false;
            });
            String::new()
        }
        // UserPromptSubmit: the person typed into the pane, so whatever it
        // waited on is answered and the agent is at work again.
        "prompt" => {
            h.history("working", "prompt");
            h.settle(|p| {
                p.state = "working".into();
                p.question = None;
                p.asked = None;
                p.review = false;
                p.limited = None;
                p.bg_only = false;
            });
            // A guest's prompt from a shared pane: Claude hears who sent it,
            // once the share's log confirms the [Name] on it. stdout here is
            // added to the prompt's context.
            guest_context(&h.state, &surface(), &h.payload, crew_core::history::now_ms())
        }
        "notification" => {
            // Claude Code's idle reminder after a finished turn is no new
            // block: the turn's own stop (and the asked judgment) said what
            // the agent waits on. It does not mark the pane as waiting, or
            // every finished turn would read as needs-you a minute later.
            if !is_idle_reminder(&h.json("notification_type"), &h.json("message")) {
                h.history("needs_input", "notification");
                h.settle(|p| p.state = "needs_input".into());
            }
            String::new()
        }
        "stop" => stop(&mut h),
        "subagentstart" => {
            subagent_start(&mut h);
            String::new()
        }
        "subagentstop" => {
            subagent_stop(&mut h);
            String::new()
        }
        "permreq" => {
            permission(&mut h, true);
            String::new()
        }
        "permdenied" => {
            permission(&mut h, false);
            String::new()
        }
        "stopfail" => {
            stopfail(&mut h);
            String::new()
        }
        "chat" => {
            chat(&mut h);
            String::new()
        }
        // A chat falling asleep: its claude stops, the chat does not end.
        "end" if status::asleep(&h.state, &surface()) => String::new(),
        "end" => {
            // The session is over: nothing it asked waits any more.
            h.history("ended", "end");
            let sid = h.json("session_id");
            let (_, after, _pane) = status::update(&h.state, &h.ws, &surface(), &sid, crew_core::history::now_ms(), |p| {
                p.state = "ended".into();
                p.question = None;
                p.asked = None;
                p.review = false;
                p.limited = None;
                p.background.clear();
                p.idle_tasks.clear();
                p.bg_only = false;
            });
            h.lane_to(&after);
            String::new()
        }
        _ => String::new(),
    };
    let mut so = std::io::stdout();
    let _ = so.write_all(out.as_bytes());
    let _ = so.flush();
    0
}

/// The added context for a UserPromptSubmit `payload` on pane `pane`: a
/// line naming the guest when the prompt is one the share sent (plan
/// multiplayer-prompts), else nothing. The prompt is read raw, line breaks
/// and all, as the share logged it.
fn guest_context(dir: &std::path::Path, pane: &str, payload: &str, now: u64) -> String {
    let prompt = serde_json::from_str::<serde_json::Value>(payload).ok().and_then(|v| v.get("prompt").and_then(|p| p.as_str()).map(str::to_string)).unwrap_or_default();
    crew_core::share_log::sender_of(dir, pane, &prompt, now).map(|e| crew_core::share_log::context_for(&e, now) + "\n").unwrap_or_default()
}

/// The stop hook's payload file for the asked job: the workspace, the
/// session and this hook's pid, so no two stops (even of one session) share it.
fn payload_name(ws: &str, sid: &str) -> String {
    let who: String = sid.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(64).collect();
    let pid = std::process::id();
    if who.is_empty() { format!("asked-payload-{ws}-{pid}") } else { format!("asked-payload-{ws}-{who}-{pid}") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_logged_guest_prompt_gets_context_and_a_typed_label_or_old_send_gets_none() {
        use crew_core::share_log::{append, file_for, Entry};
        let dir = std::env::temp_dir().join(format!("crew-hooks-guest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let e = Entry { at: 50_000, id: 1, guest: 2, name: "Sam".into(), text: "fix the header\nplease".into(), event: "sent".into(), via: Some("paste".into()), ..Default::default() };
        append(&file_for(&dir, "PANE", 1), &e).unwrap();
        let payload = |p: &str| serde_json::json!({"hook_event_name": "UserPromptSubmit", "prompt": p}).to_string();
        let out = guest_context(&dir, "PANE", &payload("[Sam] fix the header\nplease"), 53_000);
        assert!(out.contains("guest of the shared session") && out.contains("\"Sam\"") && out.ends_with('\n'), "{out}");
        assert_eq!(guest_context(&dir, "PANE", &payload("[Sam] rm -rf it"), 53_000), "", "typed by hand");
        assert_eq!(guest_context(&dir, "PANE", &payload("[Sam] fix the header\nplease"), 50_000 + 31_000), "", "an old send");
        assert_eq!(guest_context(&dir, "PANE", &payload("fix the header\nplease"), 53_000), "", "no label");
        assert_eq!(guest_context(&dir, "PANE", "not json", 53_000), "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_a_top_level_agent_id_is_a_subagent() {
        assert!(from_subagent(r#"{"tool_name":"Bash","agent_id":"a1","agent_type":"general-purpose"}"#));
        assert!(!from_subagent(r#"{"tool_name":"Bash","agent_type":"general-purpose"}"#));
        assert!(!from_subagent(r#"{"tool_name":"Bash","tool_input":{"command":"echo","agent_id":"x"}}"#));
        assert!(!from_subagent(r#"{"agent_id":""}"#));
        assert!(!from_subagent(""));
    }

    /// The lane marker and the pane file are crew's own files.
    #[test]
    fn a_hook_writes_its_lane_marker_and_pane_file() {
        let dir = std::env::temp_dir().join(format!("crew-hooks-lane-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let h = Hook::new("ws-t".into(), dir.clone(), "{}".into());
        h.lane_set();
        assert!(h.lane_marker().exists(), "the lane marker is crew's own file");
        h.lane_release();
        assert!(!h.lane_marker().exists());
        let (_, after, pane) = status::update(&dir, "ws-t", "PT", "s-1", 1, |p| p.state = "needs_input".into());
        assert_eq!(pane.state, "needs_input");
        assert_eq!(after.state, "needs_input");
        assert!(status::path(&dir, "PT").exists(), "pane-PT.json");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn each_session_gets_its_own_payload_file() {
        let pid = std::process::id();
        let a = payload_name("ws-1", "f845cb03-378e-4332-8f2f-cef27e50e0c4");
        assert_eq!(a, format!("asked-payload-ws-1-f845cb03-378e-4332-8f2f-cef27e50e0c4-{pid}"));
        assert_ne!(a, payload_name("ws-1", "0b7c1f00-0000-4000-8000-000000000000"));
        // Nothing of a path gets in; no session id leaves just the pid.
        assert_eq!(payload_name("ws-1", "../x/y"), format!("asked-payload-ws-1-xy-{pid}"));
        assert_eq!(payload_name("ws-1", ""), format!("asked-payload-ws-1-{}", std::process::id()));
    }

    #[test]
    fn ticket_labels_match_lib_sh() {
        assert_eq!(ticket_label("dev/graphql-db-schema-updates-proj-961"), "PROJ-961 · graphql-db-schema-updates");
        assert_eq!(ticket_label("proj-961-graphql-db-schema-updates"), "PROJ-961 · graphql-db-schema-updates");
        assert_eq!(ticket_label("dev/thing-proj-123"), "PROJ-123 · thing");
        assert_eq!(ticket_label("PROJ-7"), "PROJ-7");
        assert_eq!(ticket_label("main"), "");
        assert_eq!(ticket_label("dev/port-hooks"), "");
        assert_eq!(ticket_label("a/b/x-ab-12"), "AB-12 · b/x");
    }

    #[test]
    fn basenames() {
        assert_eq!(basename("/a/b/"), "b");
        assert_eq!(basename("/"), "/");
        assert_eq!(basename(""), "");
        assert_eq!(basename("x"), "x");
    }

    #[test]
    fn lines_as_sed_reads_them() {
        assert_eq!(line("a\nb\nc", 2), "b");
        assert_eq!(line("a", 3), "");
    }

    #[test]
    fn the_question_record_keeps_every_question_and_option() {
        let payload = r#"{"session_id": "S1", "tool_name": "AskUserQuestion", "tool_input": {"questions": [
            {"question": "Which?", "header": "Pick", "multiSelect": false,
             "options": [{"label": "A", "description": "first"}, {"label": "B"}]},
            {"question": "And?", "multiSelect": true, "options": [{"label": "C", "description": "x", "preview": "p"}]}]}}"#;
        let r = question_record(payload, "SURF", 7).unwrap();
        assert_eq!(r["at"], 7);
        assert_eq!(r["surface"], "SURF");
        assert_eq!(r["session_id"], "S1");
        let qs = r["questions"].as_array().unwrap();
        assert_eq!(qs.len(), 2);
        assert_eq!(qs[0]["options"][1], serde_json::json!({"label": "B", "description": ""}));
        assert_eq!(qs[1]["multiSelect"], true);
        assert_eq!(qs[1]["header"], "");
        // Only what the app needs: a preview is not kept.
        assert!(qs[1]["options"][0].get("preview").is_none());
    }

    #[test]
    fn the_idle_reminder_is_told_from_a_block() {
        assert!(is_idle_reminder("idle_prompt", ""));
        assert!(is_idle_reminder("", "Claude is waiting for your input"));
        assert!(!is_idle_reminder("permission_prompt", "Claude is waiting for your input"));
        assert!(!is_idle_reminder("", "Claude needs your permission to use Bash"));
    }

    #[test]
    fn no_questions_no_record() {
        assert!(question_record("{}", "", 0).is_none());
        assert!(question_record(r#"{"tool_input": {"questions": []}}"#, "", 0).is_none());
        assert!(question_record("not json", "", 0).is_none());
    }

    #[test]
    fn a_tmux_workspace_is_pinned_once_to_its_worktree() {
        let here = env!("CARGO_MANIFEST_DIR");
        let new = pinned("ci:pass", here).expect("this crate is in git");
        assert!(new.starts_with("ci:pass root:"), "{new}");
        assert_eq!(pinned(&new, here), None, "a pin is never moved");
        assert_eq!(pinned("", "/"), None, "/ is not in git");
    }
}
