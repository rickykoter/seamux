//! The live agent wall: every terminal pane in the app's tmux, its agent's
//! state and its last lines, refreshed when the hub ticks it, with reply.
//!
//! The wall polls its source (tmux_feed::TmuxSource): the panes and their
//! agents, then every terminal's text in parallel over a small pool of
//! sources. An event that names a known surface pulls that surface's read
//! forward. The page gets a `wall:frame` event only when something it shows
//! changed.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

/// Lines of scrollback asked for: enough that, with Claude's prompt box and
/// footer cut, the preview still has a screenful of the agent's own words.
pub const READ_LINES: u32 = 160;
/// Lines kept per tile: enough to fill a tall window's preview.
pub const TILE_LINES: usize = 120;
/// A reply longer than this is refused rather than typed into an agent.
pub const REPLY_MAX: usize = 4000;
/// One surface is re-read on an event at most this often.
pub const PULL_GAP: Duration = Duration::from_millis(250);

/// What a [`Source`] could not do, said for a person: the Wall only ever
/// shows it.
#[derive(Debug, Clone, PartialEq)]
pub struct SourceError(pub String);

impl std::fmt::Display for SourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for SourceError {}

/// What the wall needs from a backend: the app's tmux (TmuxSource); tests
/// pass a fake.
pub trait Source: Send + Sync {
    fn current(&self) -> Result<Value, SourceError>;
    fn workspaces(&self) -> Result<Value, SourceError>;
    fn read(&self, surface: &str, lines: u32) -> Result<String, SourceError>;
    /// Type `text` into `surface` exactly as given: no escapes applied.
    fn send_raw(&self, surface: &str, text: &str) -> Result<(), SourceError>;
}

/// A terminal pane, as current.list describes it.
#[derive(Clone, Debug, PartialEq)]
pub struct Terminal {
    pub surface: String,
    pub workspace: String,
    pub label: String,
    pub cwd: String,
    /// The agent's kind (`claude`, ...), when one runs in the pane.
    pub agent: Option<String>,
    /// The agent's state (`working`, `needs_input`, `idle`, `ended`), or
    /// `shell` for a terminal with no agent.
    pub state: String,
    /// What the agent's launch marked: its model and models profile, and
    /// whether it runs ungated in a plan's root.
    pub model: Option<String>,
    pub profile: Option<String>,
    pub ungated: bool,
    /// "chat" for a chat pane (its launch marked it), None for a terminal.
    pub view: Option<String>,
}

/// The running terminal panes in a current.list result. A pane's surface
/// UUID is its projection's panel_id: what read_text and send_text take.
pub fn terminals(current: &Value) -> Vec<Terminal> {
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let items = current.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    items
        .iter()
        .filter(|i| s(i, "kind") == "terminal" && s(i, "lifecycle") == "running")
        .filter_map(|i| {
            let p = i.get("projections")?.as_array()?.first()?;
            let surface = s(p, "panel_id");
            if !crew_core::ident::is_uuid(&surface) {
                return None;
            }
            let agent = i.get("agents").and_then(Value::as_array).and_then(|a| a.first());
            Some(Terminal {
                surface,
                workspace: s(p, "workspace_id"),
                label: s(i, "label"),
                cwd: s(i, "cwd"),
                agent: agent.map(|a| s(a, "kind")).filter(|k| !k.is_empty()),
                state: agent.map(|a| s(a, "state")).filter(|k| !k.is_empty()).unwrap_or_else(|| "shell".into()),
                model: agent.map(|a| s(a, "model")).filter(|k| !k.is_empty()),
                profile: agent.map(|a| s(a, "profile")).filter(|k| !k.is_empty()),
                ungated: agent.and_then(|a| a.get("ungated")).and_then(Value::as_bool).unwrap_or(false),
                view: agent.map(|a| s(a, "view")).filter(|k| !k.is_empty()),
            })
        })
        .collect()
}

/// Workspace UUID to title, from workspace.list.
pub fn titles(workspaces: &Value) -> HashMap<String, String> {
    let rows = workspaces.get("workspaces").unwrap_or(workspaces);
    rows.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|w| {
                    let id = w.get("id")?.as_str()?.to_string();
                    let title = w.get("title").and_then(Value::as_str).unwrap_or("").to_string();
                    Some((id, title))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Workspace UUID to its pinned worktree (the root: token in its
/// description), from workspace.list; only workspaces that have one.
pub fn pins(workspaces: &Value) -> HashMap<String, String> {
    let rows = workspaces.get("workspaces").unwrap_or(workspaces);
    rows.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|w| {
                    let id = w.get("id")?.as_str()?.to_string();
                    let root = crew_core::worktree::root_of(w.get("description").and_then(Value::as_str).unwrap_or("")).filter(|r| std::path::Path::new(r).is_dir())?;
                    Some((id, root))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Each open plan's owner pane (deep-plan's owner.surface, upper-cased) to
/// the plan's slug, from deep-plan's state files in `dir`.
/// Each state file is parsed again only when its mtime moves: the wall
/// ticks often and a plan's state rarely changes.
pub fn owners(dir: &std::path::Path) -> HashMap<String, String> {
    use std::sync::Mutex;
    type Seen = HashMap<std::path::PathBuf, (std::time::SystemTime, Option<(String, String)>)>;
    static CACHE: Mutex<Option<Seen>> = Mutex::new(None);
    let Ok(rd) = std::fs::read_dir(dir) else { return HashMap::new() };
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    let mut live = std::collections::HashSet::new();
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Some(mtime) = e.metadata().ok().and_then(|m| m.modified().ok()) else { continue };
        live.insert(p.clone());
        let fresh = cache.get(&p).is_some_and(|(t, _)| *t == mtime);
        if !fresh {
            let owner = std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| {
                let phase = v.get("phase").and_then(Value::as_str).unwrap_or("");
                if matches!(phase, "done" | "closed" | "") {
                    return None;
                }
                let surface = v.get("owner").and_then(|o| o.get("surface")).and_then(Value::as_str).unwrap_or("").to_string();
                let slug = v.get("slug").and_then(Value::as_str).unwrap_or("").to_string();
                (!surface.is_empty() && !slug.is_empty()).then_some((surface.to_uppercase(), slug))
            });
            cache.insert(p.clone(), (mtime, owner));
        }
        if let Some((_, Some((surface, slug)))) = cache.get(&p) {
            // A pane that owns two open plans names both.
            out.entry(surface.clone()).and_modify(|s: &mut Vec<String>| s.push(slug.clone())).or_insert_with(|| vec![slug.clone()]);
        }
    }
    cache.retain(|p, _| live.contains(p));
    out.into_iter()
        .map(|(k, mut v)| {
            v.sort();
            (k, v.join(", "))
        })
        .collect()
}

/// Whether `cwd` is outside the pinned worktree `root`, compared as real
/// paths (a symlinked spelling of the same tree is inside).
pub fn is_outside(cwd: &str, root: &str) -> bool {
    if cwd.is_empty() || root.is_empty() {
        return false;
    }
    let real = |p: &str| std::fs::canonicalize(p).map(|x| x.to_string_lossy().into_owned()).unwrap_or_else(|_| p.to_string());
    let (c, r) = (real(cwd), real(root.trim_end_matches('/')));
    let r = r.trim_end_matches('/');
    !(c == r || c.starts_with(&format!("{r}/")))
}

/// Workspace UUID to its colour, from workspace.list: the colour crew-color
/// registered for its worktree (the root: pin in its description, else its
/// folder or the worktree that folder sits in: colors::peek_within), the same
/// lookup the board's cards use (crew-board state.rs). Only workspaces that
/// have a colour.
pub fn colors(workspaces: &Value) -> HashMap<String, String> {
    colors_with(workspaces, &crew_core::colors::peek_within)
}

/// `colors`, with the registry lookup passed in (tests pass a fake one).
pub fn colors_with(workspaces: &Value, registered: &dyn Fn(&str) -> Option<String>) -> HashMap<String, String> {
    let rows = workspaces.get("workspaces").unwrap_or(workspaces);
    let text = |w: &Value, k: &str| w.get(k).and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    rows.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|w| {
                    let id = w.get("id")?.as_str()?.to_string();
                    let dir = text(w, "current_directory");
                    if dir.is_empty() {
                        return None;
                    }
                    let c = registered(&crew_core::worktree::root_or(&text(w, "description"), &dir))?;
                    let c = c.trim().to_string();
                    (!c.is_empty()).then_some((id, c))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// A full-width rule Claude Code draws around its prompt box.
fn is_rule(line: &str) -> bool {
    let t = line.trim();
    t.chars().count() >= 20 && t.chars().all(|c| c == '─')
}

/// Notices Claude Code prints over its prompt box, not the agent's words.
fn is_notice(line: &str) -> bool {
    let t = line.trim();
    crew_core::claude_update::is_notice(t) || t.starts_with("new task? /clear")
}

/// The agent panes whose last read showed Claude Code's update notice
/// (crew_core::claude_update::screen_notice), by surface, upper case.
fn noticed_set() -> &'static std::sync::Mutex<HashSet<String>> {
    static N: std::sync::OnceLock<std::sync::Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    N.get_or_init(Default::default)
}

/// Keep what one read of `surface` says about the update notice.
fn note_notice(surface: &str, agent: bool, text: &str) {
    let on = agent && crew_core::claude_update::screen_notice(text);
    let mut n = noticed_set().lock().unwrap_or_else(|p| p.into_inner());
    if on {
        n.insert(surface.to_uppercase());
    } else {
        n.remove(&surface.to_uppercase());
    }
}

/// The agent panes showing the update notice now, by surface (upper case).
pub fn noticed() -> HashSet<String> {
    noticed_set().lock().unwrap_or_else(|p| p.into_inner()).clone()
}

/// An agent pane's last `n` lines of its own words. Claude Code ends the
/// screen with its prompt box (a rule, the `❯` input line, a rule) and the
/// status lines under it; all of that is cut, so is a notice above the box,
/// and runs of blank lines fold to one. A box that does not start with `❯`
/// is a question being asked (its options), and stays: that is what the
/// person needs to see. A plain shell keeps its tail as is.
pub fn clean(text: &str, agent: bool, n: usize) -> Vec<String> {
    if !agent {
        return tail(text, n);
    }
    let mut lines: Vec<&str> = text.lines().map(str::trim_end).collect();
    let rules: Vec<usize> = lines.iter().enumerate().filter(|(_, l)| is_rule(l)).map(|(i, _)| i).collect();
    if rules.len() >= 2 {
        let (top, bottom) = (rules[rules.len() - 2], rules[rules.len() - 1]);
        let first = lines.get(top + 1).map(|l| l.trim_start()).unwrap_or("");
        if bottom > top + 1 && first.starts_with('❯') {
            lines.truncate(top);
        }
    }
    let mut out: Vec<&str> = Vec::new();
    for l in lines {
        if is_notice(l) {
            continue;
        }
        if l.trim().is_empty() && out.last().is_none_or(|p| p.trim().is_empty()) {
            continue;
        }
        out.push(l);
    }
    tail(&out.join("\n"), n)
}

/// The last `n` lines of a read, with trailing blank lines dropped.
pub fn tail(text: &str, n: usize) -> Vec<String> {
    let mut lines: Vec<&str> = text.lines().map(str::trim_end).collect();
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    let start = lines.len().saturating_sub(n);
    lines[start..].iter().map(|l| l.to_string()).collect()
}

/// A native pane's foreground command that ended, leaving a bare shell: a
/// watcher or a server that died where nobody was looking.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Exited {
    pub command: String,
    /// The exit code, when the shell reported one; None otherwise.
    pub code: Option<i32>,
    /// When the wall saw it end (ms since the epoch).
    pub at: u64,
}

/// One tick of exit tracking. `running` is each live native pane's
/// foreground command (None for a bare shell), by surface. A pane that ran
/// a command last tick and runs none now gets an `Exited`; one that starts a
/// command again loses it. Panes that are gone leave both maps.
pub fn track_exits(last: &mut HashMap<String, String>, exited: &mut HashMap<String, Exited>,
                   running: &[(String, Option<String>)], now: u64) {
    let live: HashSet<&str> = running.iter().map(|(s, _)| s.as_str()).collect();
    last.retain(|s, _| live.contains(s.as_str()));
    exited.retain(|s, _| live.contains(s.as_str()));
    for (surface, cmd) in running {
        match cmd {
            Some(c) => {
                last.insert(surface.clone(), c.clone());
                exited.remove(surface);
            }
            None => {
                if let Some(c) = last.remove(surface) {
                    exited.insert(surface.clone(), Exited { command: c, code: None, at: now });
                }
            }
        }
    }
}

/// One pane on the wall.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Tile {
    pub surface: String,
    pub workspace: String,
    pub workspace_title: String,
    pub label: String,
    pub cwd: String,
    pub agent: Option<String>,
    pub state: String,
    pub lines: Vec<String>,
    /// Why the text could not be read this time.
    pub error: Option<String>,
    /// The workspace's colour (`#RRGGBB`), when it has one.
    pub color: Option<String>,
    /// When this pane entered its current state, as the wall first saw it
    /// (ms since the epoch): how long a needs-you agent has waited.
    pub since: u64,
    /// What a native pane's shell (or Claude's) is running now ("cargo test").
    pub running: Option<String>,
    /// A native pane rang the bell since it was last looked at.
    pub bell: bool,
    /// What a native Claude says the conversation is about ("Fix Dock
    /// button sizes"), once it has read the first prompt.
    pub topic: Option<String>,
    /// The workspace's pinned worktree (its root: token), "" without one.
    pub root: String,
    /// The plan this pane owns (deep-plan's owner pane), by slug.
    pub owner: Option<String>,
    /// The command this native pane last ran, if it ended and nothing has
    /// run since: shown on the tile, which rings its bell.
    pub exited: Option<Exited>,
    /// The pane's cwd has left the workspace's pinned worktree.
    pub outside: bool,
    /// Its Claude's task list, "3/5 · what is in progress" (its pane file).
    pub progress: Option<String>,
    /// The agent's model, as its launch marked it.
    pub model: Option<String>,
    /// The models profile it runs, and that profile's slot map
    /// ("opus → x, haiku → y") for the tab's tooltip.
    pub profile: Option<String>,
    pub slots: Option<String>,
    /// Started with --ungated in a plan's root.
    pub ungated: bool,
    /// "chat" for a chat pane: the Dock shows its chat, not its terminal.
    pub view: Option<String>,
    /// bash-guard holds a command in this pane for the person's OK
    /// (crew_core::held): the pane needs them whatever its state says.
    pub held: bool,
}

/// Each pane file's task progress, by surface (upper case).
fn progress_of(dir: &std::path::Path) -> HashMap<String, String> {
    crew_core::status::all(dir).into_iter().filter_map(|p| Some((p.surface.to_uppercase(), p.progress?))).collect()
}

/// The panes with a live held command (crew_core::held), by surface (upper
/// case). Read only: a record whose pane moved on is held_app's and the
/// board's to clear, not the wall's.
fn held_of(dir: &std::path::Path) -> HashSet<String> {
    crew_core::status::all(dir)
        .into_iter()
        .filter(|p| {
            // Keyed as the board keys it (rank.rs held_by_ws), in either case.
            let k = p.key();
            [k.to_string(), k.to_uppercase(), k.to_lowercase()]
                .iter()
                .any(|k| crew_core::held::read(dir, k).is_some_and(|h| crew_core::held::live(&h, Some(p))))
        })
        .map(|p| p.surface.to_uppercase())
        .collect()
}

/// The `wall:frame` payload: every tile, in current.list's order.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Frame {
    pub tiles: Vec<Tile>,
    /// Set when current.list itself failed; the tiles are the last ones seen.
    pub error: Option<String>,
}

#[derive(Default)]
struct State {
    terms: Vec<Terminal>,
    /// The native panes' signals at the last tick.
    signals: HashMap<String, crate::pty::PaneSignals>,
    titles: HashMap<String, String>,
    colors: HashMap<String, String>,
    pins: HashMap<String, String>,
    owners: HashMap<String, String>,
    /// Per surface (upper case): its pane file's task progress.
    progress: HashMap<String, String>,
    /// The surfaces (upper case) with a held command (held_of).
    held: HashSet<String>,
    /// Per surface: the state last seen, and when it was first seen.
    since: HashMap<String, (String, u64)>,
    /// Per native surface (upper case): the foreground command last seen,
    /// and the one that ended with nothing run since (track_exits).
    last_cmd: HashMap<String, String>,
    exited: HashMap<String, Exited>,
    text: HashMap<String, Result<Vec<String>, String>>,
    error: Option<String>,
    sent: Option<Frame>,
}

pub struct Wall {
    pool: Vec<Arc<dyn Source>>,
    /// Reply and resume use their own source, so a click never queues
    /// behind a tick's reads.
    actions: Arc<dyn Source>,
    pub interval: Duration,
    /// How long until the next tick; `interval` when none is set.
    pace: Mutex<Option<Box<dyn Fn() -> Duration + Send + Sync>>>,
    state: Mutex<State>,
    pulled: Mutex<HashMap<String, Instant>>,
    /// Where an agent's state comes from when the source says `unknown`: surface
    /// UUID (upper case) to the last state recorded for it, or `shell` when
    /// its process is gone.
    hint: Mutex<Option<StateHint>>,
    signals: Mutex<Option<SignalsProbe>>,
    /// The panes whose own Claude is alive, with the state crew's hooks last
    /// wrote for them (crew_core::status::live_states). This wins over the
    /// source's own state.
    truth: Mutex<Option<StateHint>>,
    /// crew's state dir and history dir: a working pane quiet for a while is
    /// checked against the screen this poll read (status::settle_interrupted).
    crew: Mutex<Option<(std::path::PathBuf, std::path::PathBuf)>>,
}

/// See `Wall::hint`.
pub type StateHint = Box<dyn Fn() -> HashMap<String, String> + Send + Sync>;

/// Each native pane's signals (what runs, a bell), by upper-case surface.
pub type SignalsProbe = Box<dyn Fn() -> std::collections::HashMap<String, crate::pty::PaneSignals> + Send + Sync>;

impl Wall {
    /// `pool` holds one source per parallel reader; at least one.
    pub fn new(pool: Vec<Arc<dyn Source>>, interval: Duration) -> Wall {
        assert!(!pool.is_empty(), "the wall needs a source");
        let actions = pool[0].clone();
        Wall::with_actions(pool, actions, interval)
    }

    /// As `new`, with a separate source for reply and jump.
    pub fn with_actions(pool: Vec<Arc<dyn Source>>, actions: Arc<dyn Source>, interval: Duration) -> Wall {
        assert!(!pool.is_empty(), "the wall needs a source");
        Wall { pool, actions, interval, pace: Mutex::default(), state: Mutex::new(State::default()), pulled: Mutex::default(), hint: Mutex::default(), signals: Mutex::default(), truth: Mutex::default(), crew: Mutex::default() }
    }

    /// Ask `pace` for the time between ticks instead of `interval`.
    pub fn set_pace(&self, pace: Box<dyn Fn() -> Duration + Send + Sync>) {
        *self.pace.lock().unwrap() = Some(pace);
    }

    /// Where crew keeps pane files and history: each poll then settles a
    /// working pane whose turn ended with no Stop (an Esc) against the screen
    /// it just read. Unset, nothing is written.
    pub fn set_crew_dirs(&self, state: std::path::PathBuf, history: std::path::PathBuf) {
        *self.crew.lock().unwrap() = Some((state, history));
    }

    /// A working pane quiet past crew_core::status::INTERRUPT_QUIET_MS whose
    /// screen this poll shows no turn running goes idle in its file. The next
    /// poll's truth probe carries it into the tiles. True when any changed.
    fn settle_interrupts(&self, reads: &HashMap<String, Result<Vec<String>, String>>) -> bool {
        let Some((dir, hist)) = self.crew.lock().unwrap().clone() else { return false };
        let now = crew_core::history::now_ms();
        let by_up: HashMap<String, &Vec<String>> =
            reads.iter().filter_map(|(s, r)| r.as_ref().ok().map(|l| (s.to_uppercase(), l))).collect();
        let mut changed = false;
        for p in crew_core::status::interrupt_suspects(&dir, now) {
            if let Some(lines) = by_up.get(&p.surface.to_uppercase()) {
                changed |= crew_core::status::settle_interrupted(&dir, &hist, &p, &lines.join("\n"), now);
            }
        }
        changed
    }

    /// Each pane's signals (what runs, a bell), asked once per poll.
    pub fn set_signals_probe(&self, probe: SignalsProbe) {
        *self.signals.lock().unwrap() = Some(probe);
    }

    /// The person looked at `workspace`: forget the commands that ended there.
    /// True when there was one.
    pub fn heard(&self, workspace: &str) -> bool {
        let mut st = self.state.lock().unwrap();
        let panes: HashSet<String> = st.terms.iter().filter(|t| t.workspace == workspace).map(|t| t.surface.to_uppercase()).collect();
        let had = st.exited.len();
        st.exited.retain(|s, _| !panes.contains(s));
        st.exited.len() < had
    }

    /// Fill an agent's `unknown` state from `hint`, which is asked once per
    /// poll and only then.
    pub fn set_state_hint(&self, hint: StateHint) {
        *self.hint.lock().unwrap() = Some(hint);
    }

    /// The panes whose Claude is alive, by upper-case surface, with their
    /// state; asked once per poll and on each fresh look at one pane.
    pub fn set_truth_probe(&self, probe: StateHint) {
        *self.truth.lock().unwrap() = Some(probe);
    }

    /// A pane whose own Claude is alive takes the state crew recorded for it
    /// (ADR: crew's pane files decide whether a pane is working): a source's
    /// "working" or "idle" can outlive the turn, and its "ended" or "unknown"
    /// can miss a resumed one. Its needs_input alone stands over the file,
    /// so a fresh permission prompt is never hidden behind an older file.
    fn apply_truth(&self, terms: &mut [Terminal]) {
        if terms.iter().all(|t| t.state == "needs_input") {
            return;
        }
        let guard = self.truth.lock().unwrap();
        let Some(probe) = guard.as_ref() else { return };
        let live = probe();
        for t in terms.iter_mut().filter(|t| t.state != "needs_input") {
            if let Some(s) = live.get(&t.surface.to_uppercase()) {
                t.agent.get_or_insert_with(|| "claude".into());
                t.state = s.clone();
            }
        }
    }

    /// Forget the last frame sent, so the next poll sends it again (the page
    /// missed it: emit failed).
    pub fn resend(&self) {
        self.state.lock().unwrap().sent = None;
    }

    /// The last frame sent, for a page that loads after it went out.
    pub fn last(&self) -> Option<Frame> {
        self.state.lock().unwrap().sent.clone()
    }

    /// Whether `surface` is a terminal on the wall now (for event pull-forward).
    pub fn knows(&self, surface: &str) -> bool {
        self.state.lock().unwrap().terms.iter().any(|t| t.surface == surface)
    }

    /// Re-list the panes and read every terminal, in parallel. Returns the
    /// frame when it differs from the last one returned.
    pub fn tick(&self) -> Option<Frame> {
        let listed = self.pool[0].current();
        let listing = self.pool[0].workspaces().ok();
        let titles = listing.as_ref().map(titles);
        let colors = listing.as_ref().map(colors);
        let pins = listing.as_ref().map(pins);
        let owners = owners(&crew_board::server::dp_state());
        let progress = progress_of(&crew_board::state::state_dir());
        let held = held_of(&crew_core::home::xdg_cache());
        let mut terms = match &listed {
            Ok(v) => terminals(v),
            Err(_) => self.state.lock().unwrap().terms.clone(),
        };
        // The pane's own file before history: the hint fills only what is left unknown.
        self.apply_truth(&mut terms);
        self.apply_hint(&mut terms);
        let reads = self.read_all(&terms);
        self.settle_interrupts(&reads);
        let signals = self.signals.lock().unwrap().as_ref().map(|p| p()).unwrap_or_default();
        let mut st = self.state.lock().unwrap();
        st.signals = signals;
        st.error = listed.err().map(|e| e.to_string());
        if let Some(t) = titles {
            st.titles = t;
        }
        if let Some(c) = colors {
            st.colors = c;
        }
        if let Some(p) = pins {
            st.pins = p;
        }
        st.owners = owners;
        st.progress = progress;
        st.held = held;
        st.terms = terms;
        st.text = reads;
        self.frame_if_changed(&mut st)
    }

    fn apply_hint(&self, terms: &mut [Terminal]) {
        if !terms.iter().any(|t| t.agent.is_some() && t.state == "unknown") {
            return;
        }
        let guard = self.hint.lock().unwrap();
        let Some(hint) = guard.as_ref() else { return };
        let known = hint();
        for t in terms.iter_mut().filter(|t| t.agent.is_some() && t.state == "unknown") {
            if let Some(s) = known.get(&t.surface.to_uppercase()) {
                if s == "shell" {
                    // The agent's process is gone; what is left is a terminal.
                    t.agent = None;
                }
                t.state = s.clone();
            }
        }
    }

    /// Re-read one surface now (an event named it). Returns the frame when
    /// it changed.
    pub fn pull(&self, surface: &str) -> Option<Frame> {
        if !self.knows(surface) {
            return None;
        }
        {
            let mut pulled = self.pulled.lock().unwrap();
            let now = Instant::now();
            if pulled.get(surface).is_some_and(|t| now.duration_since(*t) < PULL_GAP) {
                return None;
            }
            pulled.insert(surface.to_string(), now);
        }
        let agent = self.state.lock().unwrap().terms.iter().any(|t| t.surface == surface && t.agent.is_some());
        let read = self.pool[0].read(surface, READ_LINES).map(|t| { note_notice(surface, agent, &t); clean(&t, agent, TILE_LINES) }).map_err(|e| e.to_string());
        let mut st = self.state.lock().unwrap();
        st.text.insert(surface.to_string(), read);
        self.frame_if_changed(&mut st)
    }

    fn read_all(&self, terms: &[Terminal]) -> HashMap<String, Result<Vec<String>, String>> {
        let n = self.pool.len().min(terms.len()).max(1);
        let chunk = terms.len().div_ceil(n).max(1);
        std::thread::scope(|scope| {
            let handles: Vec<_> = terms
                .chunks(chunk)
                .zip(self.pool.iter())
                .map(|(part, src)| {
                    scope.spawn(move || {
                        part.iter()
                            .map(|t| {
                                let r = src
                                    .read(&t.surface, READ_LINES)
                                    .map(|x| { note_notice(&t.surface, t.agent.is_some(), &x); clean(&x, t.agent.is_some(), TILE_LINES) })
                                    .map_err(|e| e.to_string());
                                (t.surface.clone(), r)
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles
                .into_iter()
                .zip(terms.chunks(chunk))
                .flat_map(|(h, part)| {
                    h.join().unwrap_or_else(|_| {
                        // A reader panicked: say so on each of its tiles rather
                        // than show them blank.
                        part.iter().map(|t| (t.surface.clone(), Err("reader failed".to_string()))).collect()
                    })
                })
                .collect()
        })
    }

    fn frame_if_changed(&self, st: &mut State) -> Option<Frame> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let live: HashSet<&str> = st.terms.iter().map(|t| t.surface.as_str()).collect();
        st.since.retain(|s, _| live.contains(s.as_str()));
        // A bell asks for you, as Claude's own question does, from when it rang.
        let rung: HashSet<String> = st.signals.iter().filter(|(_, s)| s.bell).map(|(k, _)| k.clone()).collect();
        for t in st.terms.iter_mut().filter(|t| t.state != "ended" && rung.contains(&t.surface.to_uppercase())) {
            t.state = "needs_input".into();
        }
        for t in &st.terms {
            let keep = st.since.get(&t.surface).is_some_and(|(s, _)| *s == t.state);
            if !keep {
                st.since.insert(t.surface.clone(), (t.state.clone(), now));
            }
        }
        // Only native panes report what they run; the rest are left out.
        let running: Vec<(String, Option<String>)> = st.terms.iter()
            .filter_map(|t| st.signals.get(&t.surface.to_uppercase()).map(|s| (t.surface.to_uppercase(), s.running.clone())))
            .collect();
        let (mut last, mut exited) = (std::mem::take(&mut st.last_cmd), std::mem::take(&mut st.exited));
        track_exits(&mut last, &mut exited, &running, now);
        st.last_cmd = last;
        st.exited = exited;
        let tiles = st
            .terms
            .iter()
            .map(|t| {
                let (lines, error) = match st.text.get(&t.surface) {
                    Some(Ok(l)) => (l.clone(), None),
                    Some(Err(e)) => (Vec::new(), Some(e.clone())),
                    None => (Vec::new(), None),
                };
                Tile {
                    surface: t.surface.clone(),
                    workspace: t.workspace.clone(),
                    workspace_title: st.titles.get(&t.workspace).cloned().unwrap_or_default(),
                    label: t.label.clone(),
                    cwd: t.cwd.clone(),
                    agent: t.agent.clone(),
                    state: t.state.clone(),
                    lines,
                    error,
                    color: st.colors.get(&t.workspace).cloned(),
                    since: st.since.get(&t.surface).map(|(_, at)| *at).unwrap_or(now),
                    running: st.signals.get(&t.surface.to_uppercase()).and_then(|s| s.running.clone()),
                    // A command that ended rings the tile's bell too.
                    bell: st.signals.get(&t.surface.to_uppercase()).is_some_and(|s| s.bell) || st.exited.contains_key(&t.surface.to_uppercase()),
                    exited: st.exited.get(&t.surface.to_uppercase()).cloned(),
                    topic: st.signals.get(&t.surface.to_uppercase()).and_then(|s| s.topic.clone()),
                    root: st.pins.get(&t.workspace).cloned().unwrap_or_default(),
                    owner: st.owners.get(&t.surface.to_uppercase()).cloned(),
                    outside: st.pins.get(&t.workspace).is_some_and(|r| is_outside(&t.cwd, r)),
                    progress: st.progress.get(&t.surface.to_uppercase()).cloned(),
                    model: t.model.clone(),
                    profile: t.profile.clone(),
                    slots: t.profile.as_deref().and_then(|p| {
                        let dir = (!t.cwd.is_empty()).then(|| std::path::Path::new(&t.cwd));
                        crew_core::harness::slot_line(dir, p).filter(|s| !s.is_empty())
                    }),
                    ungated: t.ungated,
                    view: t.view.clone(),
                    held: t.state != "ended" && st.held.contains(&t.surface.to_uppercase()),
                }
            })
            .collect();
        let frame = Frame { tiles, error: st.error.clone() };
        if st.sent.as_ref() == Some(&frame) {
            return None;
        }
        st.sent = Some(frame.clone());
        Some(frame)
    }

    /// The live terminal `surface` names, checked against a fresh current.list:
    /// the page's copy may be a second old, and a closed pane's UUID must not
    /// reach send_text.
    fn live(&self, surface: &str) -> Result<Terminal, String> {
        if !crew_core::ident::is_uuid(surface) {
            return Err(format!("reply and jump take a surface UUID, not {surface:?}"));
        }
        let now = self.actions.current().map_err(|e| e.to_string())?;
        let mut t = terminals(&now)
            .into_iter()
            .find(|t| t.surface == surface)
            .ok_or_else(|| format!("{surface} is not a live terminal"))?;
        // Read fresh, judged as the wall judges it: a live Claude the source
        // calls ended is still mid-turn when it works.
        self.apply_truth(std::slice::from_mut(&mut t));
        Ok(t)
    }

    /// A live pane's state and workspace, read fresh.
    pub fn state_of(&self, surface: &str) -> Result<(String, String), String> {
        self.live(surface).map(|t| (t.state, t.workspace))
    }

    /// Type `text` into the agent's pane and press Enter. Only an agent's pane
    /// takes a reply: in a plain shell the text would run as a command.
    pub fn reply(&self, surface: &str, text: &str) -> Result<(), String> {
        let line = reply_line(text)?;
        let t = self.live(surface)?;
        if t.agent.is_none() || t.state == "ended" {
            return Err(format!("{} has no running agent to reply to", t.surface));
        }
        reply_to(crew_core::deliver::chat_socket(&t.surface), &line, || {
            self.actions.send_raw(&t.surface, &format!("{line}\r")).map_err(|e| e.to_string())
        })
    }

    /// Put Claude session `session` in the pane: where no Claude process
    /// runs, start it (`claude --resume`, from the session's own directory,
    /// which is where Claude looks for it); in a Claude that is not mid-turn,
    /// `/resume`. `claude_alive` is whether a Claude runs on the pane's
    /// terminal: the pane's agent can outlive its process, so the list alone
    /// cannot say a shell prompt is not a shell.
    pub fn resume(&self, surface: &str, session: &str, cwd: &str, claude_alive: bool) -> Result<(), String> {
        let t = self.live(surface)?;
        if !claude_alive && t.agent.as_deref().is_some_and(|a| a != "claude") && t.state != "ended" {
            return Err(format!("{} runs {}, not Claude", t.surface, t.agent.as_deref().unwrap_or("an agent")));
        }
        if claude_alive && t.state == "working" {
            return Err("Claude is mid-turn here; swap when it is idle".into());
        }
        if t.view.as_deref() == Some("chat") {
            return Err(format!("{} is a chat: it resumes from its own menu", t.surface));
        }
        let line = resume_line(session, cwd, claude_alive)?;
        self.actions.send_raw(&t.surface, &format!("{line}\r")).map_err(|e| e.to_string())
    }

    /// Poll every `interval` (or at set_pace's), and re-read a surface as soon
    /// as its id comes in on `pulls`; "" there ticks at once. Each changed frame goes to `emit`, which says whether the
    /// page got it. Returns when `pulls` closes.
    pub fn run(&self, pulls: Receiver<String>, emit: impl Fn(Frame) -> bool) {
        let send = |f: Frame| {
            if !emit(f) {
                self.resend();
            }
        };
        let mut next = Instant::now();
        loop {
            // A tick that is due runs first, so a steady stream of events can
            // never starve the poll.
            if Instant::now() >= next {
                if let Some(f) = self.tick() {
                    send(f);
                }
                next = Instant::now() + self.pace.lock().unwrap().as_ref().map_or(self.interval, |p| p());
            }
            let wait = next.saturating_duration_since(Instant::now());
            match pulls.recv_timeout(wait) {
                Ok(first) => {
                    // Take what else is queued, so a burst of events is one read each.
                    let mut want: HashSet<String> = HashSet::from([first]);
                    want.extend(pulls.try_iter());
                    // "" names no surface: it asks for the whole tick now.
                    if want.remove("") {
                        next = Instant::now();
                        continue;
                    }
                    for s in want {
                        if let Some(f) = self.pull(&s) {
                            send(f);
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }
}

/// A reply as one typed line: line breaks and tabs become spaces, every other
/// control character (Ctrl-C, Escape and so a bracketed-paste end marker) is
/// dropped, and an empty or over-long reply is refused.
pub fn reply_line(text: &str) -> Result<String, String> {
    let line: String = text
        .chars()
        .filter_map(|c| match c {
            '\n' | '\r' | '\t' => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        })
        .collect();
    if line.trim().is_empty() {
        return Err("empty reply".into());
    }
    if line.chars().count() > REPLY_MAX {
        return Err(format!("reply is longer than {REPLY_MAX} characters"));
    }
    Ok(line)
}

/// The line that puts `session` in a pane, on the harness and profile its
/// pane file recorded. The id must be one that harness takes (a UUID for
/// Claude; resume_session checks) and the directory free of control
/// characters: both end up on a command line.
pub fn resume_line(session: &str, cwd: &str, in_agent: bool) -> Result<String, String> {
    let word = !session.is_empty() && session.len() <= 128 && session.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c));
    if !word || (in_agent && !crew_core::ident::is_uuid(session)) {
        return Err(format!("{session:?} is not a session id"));
    }
    if in_agent {
        return Ok(format!("/resume {session}"));
    }
    if cwd.chars().any(char::is_control) {
        return Err("the session's directory has control characters".into());
    }
    let dir = (!cwd.is_empty()).then(|| std::path::Path::new(cwd));
    let resume = crew_core::harness::resume_session(Some(session), dir)?;
    if cwd.is_empty() {
        return Ok(resume);
    }
    // Braced: the line is a mark, maybe exports, then the agent, and none of
    // it may run when the cd fails.
    Ok(format!("cd '{}' && {{ {resume}; }}", cwd.replace('\'', "'\\''")))
}

/// The Dock's reply: to a chat pane's relay (`chat`, its socket) as a
/// message from the Dock, else by `typed`, which types it into the pane.
pub fn reply_to(chat: Option<std::path::PathBuf>, line: &str, typed: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let msg = crew_core::deliver::Message::Text { text: line.to_string(), sender: Some(serde_json::json!({"name": "dock"})) };
    crew_core::deliver::deliver_to(chat, &msg, || typed().map(|()| String::new())).map(|_| ())
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_pane_with_a_held_command_is_flagged_while_its_session_runs() {
        use crew_core::{held, status};
        let d = std::env::temp_dir().join(format!("wall-held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let pane = |surface: &str, session: &str, state: &str| {
            let mut p = status::Pane::new("W1", surface);
            p.session = session.into();
            p.state = state.into();
            status::write(&d, &p);
        };
        let rec = |surface: &str| {
            let r = serde_json::json!({"pane": surface, "workspace": "W1", "session": "s1", "cwd": "/w", "reason": "a test reason",
                                       "kind": "run", "command": "echo held", "truncated": false, "at": 7});
            std::fs::write(held::path(&d, surface), r.to_string()).unwrap();
        };
        pane("P1", "s1", "idle");
        rec("P1");
        pane("P2", "s1", "idle");
        pane("P3", "s2", "idle");
        rec("P3");
        pane("P4", "s1", "ended");
        rec("P4");
        assert_eq!(held_of(&d), HashSet::from(["P1".to_string()]), "a new session or an ended pane is not held");
        assert!(held::path(&d, "P3").exists(), "the wall only reads: a stale record is left to held_app and the board");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_command_that_ends_to_a_bare_shell_is_noticed_until_another_runs() {
        let (mut last, mut exited) = (HashMap::new(), HashMap::new());
        let s = |c: Option<&str>| vec![("S1".to_string(), c.map(String::from))];
        track_exits(&mut last, &mut exited, &s(Some("npm run watch")), 1);
        assert!(exited.is_empty());
        track_exits(&mut last, &mut exited, &s(None), 5);
        assert_eq!(exited.get("S1"), Some(&Exited { command: "npm run watch".into(), code: None, at: 5 }));
        track_exits(&mut last, &mut exited, &s(None), 9);
        assert_eq!(exited["S1"].at, 5, "still the same exit, still noticed");
        track_exits(&mut last, &mut exited, &s(Some("cargo test")), 12);
        assert!(exited.is_empty(), "running again clears it");
        track_exits(&mut last, &mut exited, &[], 13);
        assert!(last.is_empty() && exited.is_empty(), "a closed pane leaves both maps");
    }

    use super::*;

    use crew_core::deliver::testkit::{chat_says, fake_chat};

    #[test]
    fn the_dock_s_reply_goes_to_a_chat_pane_s_relay_and_nothing_is_typed() {
        let (relay, s) = fake_chat("dock-chat");
        reply_to(Some(s.clone()), "looks good, ship it", || panic!("typed into a chat pane")).unwrap();
        assert!(chat_says(&s, "echo: looks good, ship it"));
        let mut typed = false;
        reply_to(None, "x", || { typed = true; Ok(()) }).unwrap();
        assert!(typed, "a terminal pane is typed into as before");
        relay.stop();
    }

    #[test]
    fn a_workspace_wears_the_colour_crew_registered_for_its_root() {
        let list = serde_json::json!({ "workspaces": [
            // The registry's, keyed by its folder.
            { "id": "A", "current_directory": "/w/a" },
            { "id": "B", "current_directory": "/w/b" },
            // A folder the registry has no colour for: none.
            { "id": "C", "current_directory": "/w/c" },
            // No folder: nothing to look up.
            { "id": "D", "custom_color": "" },
        ]});
        let reg = |root: &str| match root {
            "/w/a" => Some("#000000".to_string()),
            "/w/b" => Some("#1565C0".to_string()),
            _ => None,
        };
        let c = colors_with(&list, &reg);
        assert_eq!(c.get("A").map(String::as_str), Some("#000000"));
        assert_eq!(c.get("B").map(String::as_str), Some("#1565C0"));
        assert!(!c.contains_key("C") && !c.contains_key("D"));
    }

    #[test]
    fn resume_line_starts_in_a_shell_and_swaps_in_an_agent() {
        let id = "4d1720f1-de6f-498e-b58e-cc8b66b09027";
        let l = resume_line(id, "/a b/it's", false).unwrap();
        assert!(l.starts_with("cd '/a b/it'\\''s' && { ") && l.ends_with(&format!("; claude --resume {id}; }}")), "{l}");
        assert!(l.contains("models mark --agent claude --harness claude"), "{l}");
        let l = resume_line(id, "", false).unwrap();
        assert!(l.ends_with(&format!("; claude --resume {id}")), "{l}");
        assert_eq!(resume_line(id, "/x", true).unwrap(), format!("/resume {id}"));
        assert!(resume_line("x; rm -rf ~", "/x", false).is_err());
        assert!(resume_line(id, "/x\n", false).is_err());
    }

    #[test]
    fn terminals_skip_browsers_and_bad_ids() {
        let v = serde_json::json!({"items": [
            {"kind": "browser", "lifecycle": "running", "projections": [{"panel_id": "B6C5E9B3-E485-4858-9D7A-1D634B52406B"}]},
            {"kind": "terminal", "lifecycle": "running", "label": "x", "cwd": "/w",
             "agents": [{"kind": "claude", "state": "needs_input"}],
             "projections": [{"panel_id": "088AC8B3-C1B1-4EB9-9A88-1DA89CDBFF76", "workspace_id": "68A92708-B9BD-4D9D-9043-A55FD88A17AA"}]},
            {"kind": "terminal", "lifecycle": "running", "agents": [], "projections": [{"panel_id": "surface:3"}]},
            {"kind": "terminal", "lifecycle": "running", "agents": [], "projections": [{"panel_id": "7C47DD0A-7A85-4389-A705-ACEF3DD0A71E"}]}
        ]});
        let t = terminals(&v);
        assert_eq!(t.len(), 2);
        assert_eq!((t[0].agent.as_deref(), t[0].state.as_str()), (Some("claude"), "needs_input"));
        assert_eq!((t[1].agent.as_deref(), t[1].state.as_str()), (None, "shell"));
    }

    #[test]
    fn reply_line_drops_control_characters() {
        assert_eq!(reply_line("yes\x03\x04 \x1b[201~go\tnow\nok").unwrap(), "yes [201~go now ok");
        assert!(reply_line("\x1b\x03").is_err());
        assert!(reply_line(&"x".repeat(REPLY_MAX + 1)).is_err());
    }

    #[test]
    fn tail_drops_trailing_blanks() {
        assert_eq!(tail("a\nb\n\n  \n", 1), vec!["b"]);
    }

    #[test]
    fn an_agent_pane_loses_its_prompt_box_and_footer() {
        let rule = "─".repeat(60);
        let pane = format!(
            "\n\nNext step: review PR #56.\n\n\n\nAll done.\n              Update available! Run: brew upgrade\n{rule}\n❯ \n{rule}\n  ⚠ seamux-mods: x\n  ⏵⏵ auto mode on"
        );
        assert_eq!(clean(&pane, true, 10), vec!["Next step: review PR #56.", "", "All done."]);
        // A plain shell keeps everything.
        assert_eq!(clean(&pane, false, 3), vec![rule.clone(), "  ⚠ seamux-mods: x".to_string(), "  ⏵⏵ auto mode on".to_string()]);
    }

    #[test]
    fn both_forms_of_the_update_notice_leave_the_tail() {
        let rule = "─".repeat(60);
        for notice in ["Update available! Run: brew upgrade", "Update available · run brew upgrade claude-code@latest"] {
            let pane = format!("All done.\n  {notice}\n{rule}\n❯ \n{rule}");
            assert_eq!(clean(&pane, true, 10), vec!["All done."], "{notice}");
        }
    }

    #[test]
    fn a_question_box_is_kept() {
        let rule = "─".repeat(60);
        let pane = format!("Which one?\n{rule}\n  1. A\n  2. B\n{rule}\nEnter to select");
        assert_eq!(clean(&pane, true, 10), vec!["Which one?", &rule, "  1. A", "  2. B", &rule, "Enter to select"]);
        assert_eq!(tail("", 3), Vec::<String>::new());
    }
}
