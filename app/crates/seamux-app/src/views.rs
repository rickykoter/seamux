//! What the views show beyond the panes: every decision waiting on the
//! person, oldest first, recent Wake rows, and the state history.
//!
//! The decisions come from files other tools keep, read fresh each build:
//! - an agent's AskUserQuestion: question-<ws>.json beside the question-<ws>
//!   marker, both written by the crew ask hook;
//! - a turn that ended on a question: asked-<ws>, its text the question;
//! - a deep-plan increment with checks only the person can record, or a plan
//!   waiting for its next go (`deep-plan status --json`);
//! - a lookout review with findings addressed and left for the person to close.
//!
//! Only decisions in a workspace with a live pane are shown: a plan or a
//! review whose worktree has no agent any more is not waiting on anyone.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use crew_core::history::{self, Entry};
use serde::Serialize;
use serde_json::Value;

use crate::wall::Tile;

/// How far back the frame's history reaches.
pub const HISTORY_WINDOW: Duration = Duration::from_secs(2 * 3600);
/// Wake rows in a frame.
pub const WAKE_ROWS: usize = 120;
/// How long a poll-seen change waits for a hook to report it before the
/// poll records it itself.
pub const GAP_GRACE: Duration = Duration::from_secs(5);
/// A hook line this close to a poll-seen change is the same change.
pub const GAP_MATCH_MS: u64 = 15_000;

/// One option of an agent's question.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Opt {
    pub label: String,
    pub description: String,
}

/// One question of an AskUserQuestion call.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Question {
    pub question: String,
    pub header: String,
    #[serde(rename = "multiSelect")]
    pub multi_select: bool,
    pub options: Vec<Opt>,
}

/// A check on a plan increment that only the person can record.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Check {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub status: String,
}

/// Something waiting on the person. `ws` and `surface` name the pane it
/// belongs to; `since` is when it started waiting (ms since the epoch).
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Decision {
    /// An agent's AskUserQuestion, open in its pane.
    Question { ws: String, surface: String, since: u64, questions: Vec<Question> },
    /// A turn ended on a question in prose.
    Asked { ws: String, surface: String, since: u64, question: String },
    /// A deep-plan increment whose checks are the person's, or a plan waiting for go.
    Gate {
        ws: String,
        surface: String,
        since: u64,
        slug: String,
        /// The open increment, or the next one when none is open.
        n: u64,
        title: String,
        done: u64,
        total: u64,
        /// The open increment's checks still waiting on the person.
        checks: Vec<Check>,
        /// No increment is open and one is next: go next is the person's.
        ready: bool,
    },
    /// A plan family's next step: the members that can go now and the ones
    /// still waiting on the parent.
    Family { ws: String, surface: String, since: u64, parent: String, members: Vec<FamilyMember> },
    /// A lookout review with findings addressed and left to close.
    Review {
        ws: String,
        surface: String,
        since: u64,
        id: String,
        title: String,
        plan: String,
        inc: u64,
        addressed: u64,
        open: u64,
    },
}

impl Decision {
    pub fn since(&self) -> u64 {
        match self {
            Decision::Question { since, .. }
            | Decision::Asked { since, .. }
            | Decision::Gate { since, .. }
            | Decision::Family { since, .. }
            | Decision::Review { since, .. } => *since,
        }
    }
}

/// A Wake row, for the away strip.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct WakeRow {
    pub id: i64,
    pub kind: String,
    pub title: String,
    /// The row's worktree directory.
    pub dir: String,
    /// The live workspace that directory is open in, when there is one.
    pub ws: Option<String>,
    /// ms since the epoch, or 0 when the row's time does not parse.
    pub at: u64,
}

/// One history line, as the page gets it.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Change {
    pub at: u64,
    pub ws: String,
    pub surface: String,
    pub state: String,
    pub source: String,
    pub detail: String,
}

impl From<&Entry> for Change {
    fn from(e: &Entry) -> Change {
        Change {
            at: e.at,
            ws: e.ws.clone(),
            surface: e.surface.clone(),
            state: e.state.clone(),
            source: e.source.clone(),
            detail: e.detail.clone(),
        }
    }
}

/// One plan of a family, as the views show it.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct FamilyMember {
    pub slug: String,
    /// parent or child
    pub role: String,
    pub phase: String,
    pub done: u64,
    pub total: u64,
    /// The open increment, else the next one; 0 when neither.
    pub n: u64,
    pub open: bool,
    /// The live workspace working on it.
    pub ws: Option<String>,
    /// The parent increments its go still waits on.
    pub waits: Vec<u64>,
    /// Its next increment can go now, as the engine reports it: the gate
    /// shut, a next increment named, nothing in the family waited on.
    pub ready: bool,
    /// Who gives its go: "parent" for a delegated child, else "human".
    pub go: String,
    /// The hold its family's parent wrote on it, or "".
    pub held: String,
    /// Each increment's verdicts, from its family field.
    pub increments: Vec<FamilyInc>,
}

/// One member increment's verdicts, as status --json's family field has them.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct FamilyInc {
    pub n: u64,
    pub title: String,
    pub status: String,
    /// Every check folded to one word: pass, fail, pending.
    pub checks: String,
    /// The lookout review check's status, "" when it has none.
    pub review: String,
    /// Who gave its go: human, parent, self, or "".
    pub by: String,
}

/// A family: its parent and every member.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct FamilyBrief {
    pub parent: String,
    pub members: Vec<FamilyMember>,
    /// Members whose plan is done, of all members.
    pub done: u64,
    pub total: u64,
}

/// Each live workspace's priority, read from `jmap` (the turn-end judgments
/// still fresh): a workspace runs when any of its tiles is working. Only
/// priorities above 0 are kept.
pub fn priorities(tiles: &[Tile], jmap: &serde_json::Map<String, Value>, now_ms: u64) -> std::collections::BTreeMap<String, f64> {
    let mut out = std::collections::BTreeMap::new();
    // Every pane file once: one read per workspace lists the whole folder each time.
    let panes = crew_core::status::all(&crew_board::state::state_dir());
    for t in tiles {
        if t.workspace.is_empty() || out.contains_key(&t.workspace) {
            continue;
        }
        let running = tiles.iter().any(|x| x.workspace == t.workspace && x.state == "working");
        let cwd = if t.root.is_empty() { t.cwd.clone() } else { t.root.clone() };
        let w = serde_json::json!({"id": t.workspace, "cwd": cwd, "running": running});
        let p = crew_board::judgments::priority_in(&w, jmap, now_ms as f64 / 1000.0, &panes);
        if p > 0.0 {
            out.insert(t.workspace.clone(), p);
        }
    }
    out
}

/// The families among deep-plan's status rows, each member placed in its
/// live workspace (its owner's, else the pane working in its root).
pub fn families(rows: &[Value], tiles: &[Tile]) -> Vec<FamilyBrief> {
    let panes = Panes::new(tiles);
    let mut order: Vec<String> = Vec::new();
    let mut by: HashMap<String, Vec<FamilyMember>> = HashMap::new();
    for p in rows {
        let Some(f) = p.get("family").filter(|f| f.is_object()) else { continue };
        let parent = s(f, "parent");
        if parent.is_empty() {
            continue;
        }
        let ws = plan_ws(&panes, p);
        let progress = p.get("progress").cloned().unwrap_or(Value::Null);
        let open = progress.get("open").and_then(Value::as_array).and_then(|a| a.first()).cloned();
        let next = progress.get("next").filter(|n| n.is_object()).cloned();
        let waits: Vec<u64> = f.get("waitingOn").and_then(Value::as_array).map(|a| a.iter().map(|w| u(w, "n")).collect()).unwrap_or_default();
        let phase = s(p, "phase");
        let slug = s(p, "slug");
        // The engine's own verdicts, read and not re-derived: its gate says
        // nothing is authorized, it reports nothing open (so a missing gate
        // field, read as shut, still cannot offer go beside an open
        // increment), it names the next increment and the family field lists
        // nothing waited on.
        let gate_shut = !p.get("gate").and_then(|g| g.get("allow")).and_then(Value::as_bool).unwrap_or(false);
        let me = f.get("members").and_then(Value::as_array)
            .and_then(|ms| ms.iter().find(|m| s(m, "slug") == slug)).cloned().unwrap_or(Value::Null);
        let increments = me.get("increments").and_then(Value::as_array).map(|a| a.iter().map(|i| FamilyInc {
            n: u(i, "n"), title: s(i, "title"), status: s(i, "status"),
            checks: s(i, "checks"), review: s(i, "review"), by: s(i, "by"),
        }).collect()).unwrap_or_default();
        let m = FamilyMember {
            role: s(f, "role"),
            n: open.as_ref().or(next.as_ref()).map(|x| u(x, "n")).unwrap_or(0),
            open: open.is_some(),
            ready: phase == "implementing" && gate_shut && open.is_none() && next.is_some() && waits.is_empty(),
            go: if s(f, "go") == "parent" { "parent".into() } else { "human".into() },
            held: f.get("holds").and_then(|h| h.get(&slug)).and_then(Value::as_str).unwrap_or("").to_string(),
            increments,
            slug,
            phase,
            done: u(&progress, "done"),
            total: u(&progress, "total"),
            ws,
            waits,
        };
        if !by.contains_key(&parent) {
            order.push(parent.clone());
        }
        by.entry(parent).or_default().push(m);
    }
    order
        .into_iter()
        .map(|parent| {
            let mut members = by.remove(&parent).unwrap_or_default();
            // The parent first, then the children as deep-plan lists them.
            members.sort_by_key(|m| m.role != "parent");
            let done = members.iter().filter(|m| m.phase == "done").count() as u64;
            FamilyBrief { total: members.len() as u64, done, parent, members }
        })
        .collect()
}

/// A muted, snoozed or tucked worktree, as the palette lists it.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct TuckRow {
    pub path: String,
    pub level: crate::tuck::Level,
    pub at: u64,
    /// When a snooze ends (ms since the epoch).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<u64>,
    pub name: String,
    pub branch: String,
    /// The live workspaces working in it.
    pub workspaces: Vec<String>,
    /// One of them has a question or an asked turn open.
    pub waiting: bool,
    /// Its newest state change in the history, else when it was quieted.
    pub last: u64,
    /// A parked tuck's state: "pending" (closing when its turn ends) or
    /// "closed" (nothing of it open; bringing it back resumes it).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub park: Option<&'static str>,
}

/// A workspace's plan, in brief.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct PlanBrief {
    pub ws: String,
    pub slug: String,
    pub phase: String,
    pub done: u64,
    pub total: u64,
    /// The open increment, else the next one; 0 when neither.
    pub n: u64,
    /// Whether `n` is open (authorized or working) rather than next.
    pub open: bool,
    pub title: String,
    pub touched: u64,
    /// The plan's root, for the Wake's directories.
    pub root: String,
}

/// A workspace's newest lookout review, in brief.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct ReviewBrief {
    pub ws: String,
    pub id: String,
    pub plan: String,
    pub inc: u64,
    pub open: u64,
    pub addressed: u64,
    /// Resolved or dismissed.
    pub closed: u64,
    pub since: u64,
}

/// A page a workspace has open now, for the chat sheet's tabs: its newest
/// plan, each lookout review not yet closed, and an ask still unanswered.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct NowPage {
    pub ws: String,
    /// "plan", "scenarios", "review" or "ask".
    pub kind: String,
    /// The intent server path: /plan/<slug>[.review.html], /scenarios/<slug>
    /// (keyless: the Sheet adds the key), /review/<id>, /ask/<id>.
    pub path: String,
    pub label: String,
    /// A few words on where it stands: "working inc 2/5", "3 open", "waiting".
    pub state: String,
    /// It waits on the person: an ask, or a review with addressed findings.
    pub waiting: bool,
    pub since: u64,
    /// The directory its Wake rows are filed under: a plan's or review's
    /// root, an ask's cwd.
    pub root: String,
}

/// One line of the notification log, for the palette (crew_core::notifications).
#[derive(Clone, Debug, Serialize, PartialEq, Default)]
pub struct NoteBrief {
    pub at: u64,
    pub ws: String,
    pub pane: String,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub shown: bool,
    pub why: String,
}

/// How many log entries the frame carries: the palette's strip shows three,
/// and its search reads them all.
pub const NOTES_CAP: usize = 50;

/// A workspace's pull request and CI, in brief. `n` is "" when only CI is known.
#[derive(Clone, Debug, Serialize, PartialEq, Default)]
pub struct PrBrief {
    pub n: String,
    pub url: String,
    /// open, merged, closed or draft as published; "" when not known.
    pub state: String,
    /// The ci: token: pass, fail, run; "" with none.
    pub ci: String,
    /// The review: token: approved, changes; "" with none.
    pub review: String,
}

/// Each live workspace's PR and CI from `published` (by upper-case id),
/// keyed by the id as the tiles carry it.
pub fn pr_briefs(tiles: &[Tile], published: &std::collections::BTreeMap<String, crew_core::published::Published>) -> std::collections::BTreeMap<String, PrBrief> {
    let mut out = std::collections::BTreeMap::new();
    for t in tiles.iter().filter(|t| !t.workspace.is_empty()) {
        if out.contains_key(&t.workspace) {
            continue;
        }
        let Some(p) = published.get(&t.workspace.to_ascii_uppercase()) else { continue };
        let pr = p.pr.clone().unwrap_or_default();
        // A draft says so in its pr: token where the PR state does not.
        let state = if p.token("pr:") == "draft" && !pr.n.is_empty() && (pr.state == "open" || pr.state.is_empty()) { "draft".to_string() } else { pr.state };
        let b = PrBrief { n: pr.n, url: pr.url, state, ci: p.token("ci:"), review: p.token("review:") };
        if !b.n.is_empty() || !b.ci.is_empty() {
            out.insert(t.workspace.clone(), b);
        }
    }
    out
}

/// The `views:frame` payload.
#[derive(Clone, Debug, Serialize, PartialEq, Default)]
pub struct ViewsFrame {
    pub decisions: Vec<Decision>,
    pub wake: Vec<WakeRow>,
    pub history: Vec<Change>,
    /// Each live workspace's plan, waiting or not.
    pub plans: Vec<PlanBrief>,
    /// Each live workspace's newest lookout review.
    pub reviews: Vec<ReviewBrief>,
    /// Muted, snoozed and tucked worktrees, for the chip and the palette.
    pub tucked: Vec<TuckRow>,
    /// Plan families: their parent, members and waits.
    pub families: Vec<FamilyBrief>,
    /// Each live workspace's open pages, plan first, then reviews, then asks.
    pub pages: Vec<NowPage>,
    /// Each live workspace that is muted, snoozed or tucked: "mute", "snooze" or "tuck".
    pub levels: std::collections::BTreeMap<String, String>,
    /// Each live workspace's priority, 0 to 1, from the turn-end judgments
    /// (crew-board's judgments::priority_in): ⌘. and search order by it.
    /// A workspace with nothing known is left out.
    pub priority: std::collections::BTreeMap<String, f64>,
    /// Each live workspace's branch, for the session search (tuck::branch_of,
    /// cached): a tile carries none.
    pub branches: std::collections::BTreeMap<String, String>,
    /// Each live workspace's pull request and CI, as crew-sync last
    /// published them (crew_core::published): never a live call, so as
    /// fresh as the last sync. A workspace with no PR and no CI is left out.
    pub pr: std::collections::BTreeMap<String, PrBrief>,
    /// The notification log's last hours, newest first, for the palette.
    pub notes: Vec<NoteBrief>,
    /// What could not be read this time, for the page to say.
    pub problems: Vec<String>,
}

fn brief(e: crew_core::notifications::Entry) -> NoteBrief {
    NoteBrief { at: e.at, ws: e.ws, pane: e.pane, kind: e.kind, title: e.title, body: e.body, shown: e.shown, why: e.why }
}

/// Where the feed reads. `live()` is this machine's; tests point at fixtures.
pub struct Inputs {
    /// The crew hooks' state dir (~/.cache/cmux-crew).
    pub state_dir: PathBuf,
    /// lookout's reviews dir.
    pub reviews_dir: PathBuf,
    pub history_dir: PathBuf,
    /// The notification log (crew_core::notifications).
    pub notes_dir: PathBuf,
    /// Muted and tucked worktrees (tuck.rs).
    pub tuck_file: PathBuf,
    /// crew-board's ask pages and their records.
    pub asks_dir: PathBuf,
    /// The tmux backend's state dir, whose registry holds crew-sync's facts.
    pub tmux_dir: Option<PathBuf>,
    /// `deep-plan status --json`'s rows.
    pub plans: Box<dyn Fn() -> Result<Vec<Value>, String> + Send + Sync>,
    /// The Artifact Log's newest rows.
    pub wake: Box<dyn Fn(usize) -> Result<Vec<crew_store::Row>, String> + Send + Sync>,
}

impl Inputs {
    pub fn live() -> Inputs {
        Inputs {
            state_dir: crew_core::home::xdg_cache(),
            reviews_dir: crew_board::review::reviews_dir(),
            history_dir: history::dir(),
            notes_dir: crew_core::notifications::dir(),
            tuck_file: crate::tuck::Store::live().file,
            asks_dir: crew_board::ask::asks_dir(),
            tmux_dir: (crate::backend::kind() == crew_core::backend::Kind::Tmux).then(crew_core::backend::tmux::state_dir),
            plans: Box::new(plans_now),
            wake: Box::new(|n| crew_store::search("", None, None, n).map_err(|e| e.to_string())),
        }
    }
}

/// `deep-plan status --json`'s rows, run again only when a plan's files moved.
fn plans_now() -> Result<Vec<Value>, String> {
    crew_core::plan_rows::rows("node")
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn mtime_ms(p: &Path) -> u64 {
    std::fs::metadata(p).and_then(|m| m.modified()).map(ms).unwrap_or(0)
}

fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

fn u(v: &Value, k: &str) -> u64 {
    v.get(k).and_then(Value::as_u64).unwrap_or(0)
}

/// `/a/b/` and `/a/b` as one path, symlinks resolved in the longest part
/// that exists (a worktree's subdirectory may be gone while its root is
/// not, and /var is /private/var).
fn canon(p: &str) -> String {
    let p = Path::new(p.trim_end_matches('/'));
    let mut rest = Vec::new();
    let mut at = p;
    loop {
        if let Ok(c) = std::fs::canonicalize(at) {
            let mut out = c;
            for part in rest.iter().rev() {
                out.push(part);
            }
            return out.to_string_lossy().into_owned();
        }
        match (at.parent(), at.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                at = parent;
            }
            _ => return p.to_string_lossy().into_owned(),
        }
    }
}

/// The live panes, as the merge needs them.
struct Panes<'a> {
    tiles: &'a [Tile],
    /// Each tile's cwd, canonical.
    cwds: Vec<String>,
}

impl<'a> Panes<'a> {
    fn new(tiles: &'a [Tile]) -> Panes<'a> {
        Panes { tiles, cwds: tiles.iter().map(|t| canon(&t.cwd)).collect() }
    }

    /// The workspace as the wall spells it now, when a pane lives in it. UUIDs
    /// compare without case: a hook may have seen another spelling.
    fn live_ws(&self, ws: &str) -> Option<String> {
        if ws.is_empty() {
            return None;
        }
        self.tiles.iter().find(|t| t.workspace.eq_ignore_ascii_case(ws)).map(|t| t.workspace.clone())
    }

    /// The agent pane in `ws` (the first one), else any pane there.
    fn surface_in(&self, ws: &str) -> String {
        let in_ws = || self.tiles.iter().filter(|t| t.workspace.eq_ignore_ascii_case(ws));
        in_ws().find(|t| t.agent.is_some()).or_else(|| in_ws().next()).map(|t| t.surface.clone()).unwrap_or_default()
    }

    /// The workspace whose pane works in `dir` or under it; an agent pane wins.
    fn ws_for_dir(&self, dir: &str) -> Option<String> {
        if dir.is_empty() {
            return None;
        }
        let d = canon(dir);
        let under = |c: &str| c == d || c.starts_with(&format!("{d}/"));
        let hits: Vec<&Tile> = self.tiles.iter().zip(&self.cwds).filter(|(_, c)| under(c)).map(|(t, _)| t).collect();
        hits.iter().find(|t| t.agent.is_some()).or(hits.first()).map(|t| t.workspace.clone())
    }

    /// Whether a pane of `ws` works in `dir` or under it.
    fn ws_in_dir(&self, ws: &str, dir: &str) -> bool {
        if dir.is_empty() {
            return false;
        }
        let d = canon(dir);
        self.tiles.iter().zip(&self.cwds).any(|(t, c)| t.workspace.eq_ignore_ascii_case(ws) && (*c == d || c.starts_with(&format!("{d}/"))))
    }

    /// The live surface a question file names, else the workspace's agent pane.
    fn surface_or(&self, ws: &str, named: &str) -> String {
        match self.tiles.iter().find(|t| !named.is_empty() && t.workspace.eq_ignore_ascii_case(ws) && t.surface.eq_ignore_ascii_case(named)) {
            Some(t) => t.surface.clone(),
            None => self.surface_in(ws),
        }
    }
}

/// The live workspace a plan is worked in: its owner's when that works in
/// the plan's root, else the pane working in its root (the session that
/// rendered a plan may sit elsewhere), else the owner's when it is live.
fn plan_ws(panes: &Panes, p: &Value) -> Option<String> {
    let owner = p.get("owner").map(|o| s(o, "workspace")).unwrap_or_default();
    let owner_pane = p.get("owner").map(|o| s(o, "surface")).unwrap_or_default();
    let root = s(p, "root");
    // The owner's pane, where it lives; then a workspace pinned to the root.
    let by_pane = panes.tiles.iter().find(|t| !owner_pane.is_empty() && t.surface.eq_ignore_ascii_case(&owner_pane)).map(|t| t.workspace.clone());
    let pinned = || panes.tiles.iter().find(|t| !t.root.is_empty() && !root.is_empty() && canon(&t.root) == canon(&root)).map(|t| t.workspace.clone());
    by_pane
        .or_else(pinned)
        .or_else(|| panes.live_ws(&owner).filter(|w| panes.ws_in_dir(w, &root)))
        .or_else(|| panes.ws_for_dir(&root))
        .or_else(|| panes.live_ws(&owner))
}

/// The live workspace a review shows in: the pane that opened it, else the
/// workspace it was opened in, else its plan's, else a pane working in its
/// root. Asks match the same way, by what they recorded.
fn review_ws(panes: &Panes, r: &ReviewSummary, plan_wss: &HashMap<String, String>) -> Option<String> {
    let by_pane = panes.tiles.iter().find(|t| !r.pane.is_empty() && t.surface.eq_ignore_ascii_case(&r.pane)).map(|t| t.workspace.clone());
    by_pane
        .or_else(|| panes.live_ws(&r.workspace))
        .or_else(|| plan_wss.get(&r.plan).filter(|_| !r.plan.is_empty()).cloned())
        .or_else(|| panes.ws_for_dir(&r.root))
}

/// The workspace a hook file names: `<prefix><ws>`, the rest a UUID.
fn ws_of(name: &str, prefix: &str, suffix: &str) -> Option<String> {
    let ws = name.strip_prefix(prefix)?.strip_suffix(suffix)?;
    crew_core::ident::is_uuid(ws).then(|| ws.to_string())
}

fn questions_of(v: &Value) -> Vec<Question> {
    v.get("questions")
        .and_then(Value::as_array)
        .map(|qs| {
            qs.iter()
                .map(|q| Question {
                    question: s(q, "question"),
                    header: s(q, "header"),
                    multi_select: q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false),
                    options: q
                        .get("options")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().map(|o| Opt { label: s(o, "label"), description: s(o, "description") }).collect())
                        .unwrap_or_default(),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Open questions and asked turns from the hooks' state dir.
fn hook_decisions(dir: &Path, panes: &Panes) -> Vec<Decision> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out = Vec::new();
    for e in rd.filter_map(|e| e.ok()) {
        let name = e.file_name().to_string_lossy().into_owned();
        let path = e.path();
        if let Some(named) = ws_of(&name, "question-", ".json") {
            // The marker is the ask's truth (answered removes it); a .json
            // without it is left over.
            if !dir.join(format!("question-{named}")).exists() {
                continue;
            }
            let Some(ws) = panes.live_ws(&named) else { continue };
            let Some(v) = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else {
                continue;
            };
            let questions = questions_of(&v);
            if questions.is_empty() {
                continue;
            }
            let since = match u(&v, "at") {
                0 => mtime_ms(&path),
                at => at,
            };
            out.push(Decision::Question { surface: panes.surface_or(&ws, &s(&v, "surface")), ws, since, questions });
        } else if let Some(named) = ws_of(&name, "asked-", "") {
            let Some(ws) = panes.live_ws(&named) else { continue };
            let question = std::fs::read_to_string(&path).unwrap_or_default().trim().to_string();
            // The pane that was asked: its own state file says so.
            let asker = crew_core::status::panes(dir, &named).into_iter().filter(|p| p.asked.is_some()).max_by_key(|p| p.at).map(|p| p.surface).unwrap_or_default();
            out.push(Decision::Asked { surface: panes.surface_or(&ws, &asker), ws, since: mtime_ms(&path), question });
        }
    }
    out
}

/// Gates from deep-plan's status rows.
fn gate_decisions(plans: &[Value], panes: &Panes) -> Vec<Decision> {
    let mut out = Vec::new();
    for p in plans {
        if s(p, "phase") != "implementing" {
            continue;
        }
        let ws = plan_ws(panes, p);
        let Some(ws) = ws else { continue };
        let progress = p.get("progress").cloned().unwrap_or(Value::Null);
        let open = progress.get("open").and_then(Value::as_array).and_then(|a| a.first()).cloned();
        let next = progress.get("next").filter(|n| n.is_object()).cloned();
        let incs = p.get("increments").and_then(Value::as_array).cloned().unwrap_or_default();
        let (n, title, checks, ready) = match (open, next) {
            (Some(o), _) => {
                let n = u(&o, "n");
                let inc = incs.iter().find(|i| u(i, "n") == n).cloned().unwrap_or(Value::Null);
                let checks: Vec<Check> = inc
                    .get("checks")
                    .and_then(Value::as_array)
                    .map(|cs| {
                        cs.iter()
                            .filter(|c| matches!(s(c, "kind").as_str(), "manual" | "observability"))
                            .filter(|c| s(c, "status") != "pass")
                            // A pending check only the merged app can prove
                            // waits for the merge (deep-plan's done defers
                            // it); a failed one holds done and stays listed.
                            .filter(|c| !(s(c, "when") == "after-merge" && s(c, "status") == "pending"))
                            .map(|c| Check { id: s(c, "id"), kind: s(c, "kind"), name: s(c, "name"), status: s(c, "status") })
                            .collect()
                    })
                    .unwrap_or_default();
                if checks.is_empty() {
                    continue; // the agent's to prove, not the person's
                }
                (n, s(&o, "title"), checks, false)
            }
            (None, Some(nx)) => (u(&nx, "n"), s(&nx, "title"), Vec::new(), true),
            (None, None) => continue,
        };
        out.push(Decision::Gate {
            surface: panes.surface_in(&ws),
            ws,
            since: u(p, "touchedAt"),
            slug: s(p, "slug"),
            n,
            title,
            done: u(&progress, "done"),
            total: u(&progress, "total"),
            checks,
            ready,
        });
    }
    out
}

/// One review file's summary, kept while its mtime holds.
#[derive(Clone)]
struct ReviewSummary {
    id: String,
    title: String,
    root: String,
    /// The workspace and pane that opened it (lookout's source.workspace and
    /// source.pane), "" for a review opened before lookout recorded them.
    workspace: String,
    pane: String,
    plan: String,
    inc: u64,
    addressed: u64,
    open: u64,
    closed: u64,
    since: u64,
}

fn summarize_review(text: &str, path: &Path) -> Option<ReviewSummary> {
    let v: Value = serde_json::from_str(text).ok()?;
    let src = v.get("source").cloned().unwrap_or(Value::Null);
    let findings = v.get("findings").and_then(Value::as_array).cloned().unwrap_or_default();
    let count = |st: &str| findings.iter().filter(|f| s(f, "status") == st).count() as u64;
    let updated = s(&v, "updatedAt");
    let since = crew_core::py::iso_timestamp(&updated).map(|t| (t * 1000.0) as u64).unwrap_or_else(|| mtime_ms(path));
    Some(ReviewSummary {
        id: s(&v, "id"),
        title: s(&v, "title"),
        root: s(&src, "root"),
        workspace: s(&src, "workspace"),
        pane: s(&src, "pane"),
        plan: s(&src, "plan"),
        inc: u(&src, "inc"),
        addressed: count("addressed"),
        closed: count("resolved") + count("dismissed"),
        open: count("open"),
        since,
    })
}

/// How long a `deep-plan status` answer is reused: it starts node.
pub const PLANS_TTL: Duration = Duration::from_secs(5);
/// How long the Wake rows are reused: the store opens SQLite and may wait
/// on the indexer's lock.
pub const WAKE_TTL: Duration = Duration::from_secs(15);

type Fetch<T> = Arc<dyn Fn() -> Result<T, String> + Send + Sync>;

#[derive(Default)]
struct SlowState<T> {
    last: Option<(Instant, Result<T, String>)>,
    busy: bool,
}

/// A source too slow for the feed's thread: `get` answers at once with the
/// last result, and when that is older than `ttl` starts one refresh on a
/// thread of its own. A hung source then holds back only itself.
struct Slow<T> {
    fetch: Fetch<T>,
    /// Told when a refresh lands: what was built from the last answer is old.
    landed: Arc<dyn Fn() + Send + Sync>,
    ttl: Duration,
    state: Arc<Mutex<SlowState<T>>>,
}

impl<T: Clone + Send + 'static> Slow<T> {
    fn new(fetch: Fetch<T>, ttl: Duration, landed: Arc<dyn Fn() + Send + Sync>) -> Slow<T> {
        Slow { fetch, landed, ttl, state: Arc::new(Mutex::new(SlowState { last: None, busy: false })) }
    }

    /// The last result, or None before the first one lands.
    fn get(&self) -> Option<Result<T, String>> {
        let mut st = self.state.lock().unwrap();
        let stale = st.last.as_ref().is_none_or(|(at, _)| at.elapsed() >= self.ttl);
        if stale && !st.busy {
            st.busy = true;
            let (fetch, state, landed) = (self.fetch.clone(), self.state.clone(), self.landed.clone());
            std::thread::spawn(move || {
                // A fetch that panics must not leave the source busy for good.
                let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| fetch()))
                    .unwrap_or_else(|_| Err("the source panicked; it is tried again".into()));
                let mut st = state.lock().unwrap();
                st.last = Some((Instant::now(), r));
                st.busy = false;
                drop(st);
                landed();
            });
        }
        st.last.as_ref().map(|(_, r)| r.clone())
    }

    /// Block until no refresh is running (at most `limit`). For tests.
    fn settle(&self, limit: Duration) {
        let end = Instant::now() + limit;
        while self.state.lock().unwrap().busy && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// The feed: builds a frame from its inputs and the live panes.
pub struct Feed {
    state_dir: PathBuf,
    reviews_dir: PathBuf,
    history_dir: PathBuf,
    notes_dir: PathBuf,
    /// The log's day files as last read (name, mtime, size), and what they held.
    notes: Mutex<(Vec<(String, Option<SystemTime>, u64)>, Vec<crew_core::notifications::Entry>)>,
    asks_dir: PathBuf,
    tmux_dir: Option<PathBuf>,
    /// The last published facts and the mtimes of the files they came from.
    published: Mutex<(Vec<Option<SystemTime>>, std::collections::BTreeMap<String, crew_core::published::Published>)>,
    tuck: crate::tuck::Store,
    reviews: Mutex<HashMap<PathBuf, (SystemTime, Option<ReviewSummary>)>>,
    plans: Slow<Vec<Value>>,
    wake: Slow<Vec<crew_store::Row>>,
}

impl Feed {
    pub fn new(inputs: Inputs) -> Feed {
        Feed::new_telling(inputs, Arc::new(|| {}))
    }

    /// `new`, calling `landed` each time a slow source (deep-plan status, the
    /// Wake log) has answered afresh: a build made just before used the old.
    pub fn new_telling(inputs: Inputs, landed: Arc<dyn Fn() + Send + Sync>) -> Feed {
        let wake = inputs.wake;
        Feed {
            state_dir: inputs.state_dir,
            reviews_dir: inputs.reviews_dir,
            history_dir: inputs.history_dir,
            notes_dir: inputs.notes_dir,
            notes: Mutex::default(),
            asks_dir: inputs.asks_dir,
            tmux_dir: inputs.tmux_dir,
            published: Mutex::default(),
            tuck: crate::tuck::Store { file: inputs.tuck_file },
            reviews: Mutex::default(),
            plans: Slow::new(Arc::from(inputs.plans), PLANS_TTL, landed.clone()),
            wake: Slow::new(Arc::new(move || wake(WAKE_ROWS)), WAKE_TTL, landed),
        }
    }

    /// crew-sync's published facts, read again only when a file they come
    /// from changed (a frame is built every couple of seconds).
    fn published(&self) -> std::collections::BTreeMap<String, crew_core::published::Published> {
        let tmux = self.tmux_dir.as_deref();
        let stamps: Vec<Option<SystemTime>> = crew_core::published::sources(&self.state_dir, tmux)
            .iter()
            .map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok())
            .collect();
        let mut last = self.published.lock().unwrap();
        if last.0.is_empty() || last.0 != stamps {
            *last = (stamps, crew_core::published::all(&self.state_dir, tmux));
        }
        last.1.clone()
    }

    /// The log's last hours, newest first. A frame is built every couple of
    /// seconds; the day files are parsed again only when one changed, and
    /// the window is cut from what was read.
    fn notes(&self, now_ms: u64) -> Vec<NoteBrief> {
        use crew_core::notifications as n;
        let since = now_ms.saturating_sub(n::RECENT_HOURS * 3_600_000);
        let mut stamps: Vec<(String, Option<SystemTime>, u64)> = std::fs::read_dir(&self.notes_dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".jsonl"))
            .map(|e| {
                let m = e.metadata().ok();
                (e.file_name().to_string_lossy().into_owned(), m.as_ref().and_then(|m| m.modified().ok()), m.map(|m| m.len()).unwrap_or(0))
            })
            .collect();
        stamps.sort();
        let mut last = self.notes.lock().unwrap();
        // The window only moves forward, so what was read when a file last
        // changed still covers it.
        if last.0 != stamps {
            *last = (stamps, n::read_since(&self.notes_dir, since.saturating_sub(24 * 3_600_000)));
        }
        let mut v: Vec<n::Entry> = last.1.iter().filter(|e| e.at >= since).cloned().collect();
        v.reverse();
        v.truncate(NOTES_CAP);
        v.into_iter().map(brief).collect()
    }

    pub fn history_dir(&self) -> &Path {
        &self.history_dir
    }

    /// Start the slow sources and wait until they have answered (at most
    /// `limit`): the next build sees them. Tests and the first frame use it.
    pub fn prime(&self, limit: Duration) {
        let _ = (self.plans.get(), self.wake.get());
        self.plans.settle(limit);
        self.wake.settle(limit);
    }

    /// Every review with a live workspace to show it in: the pane that opened
    /// it, else the workspace it was opened in, else its plan's (`plan_wss`,
    /// by slug), else a pane working in its root.
    fn live_reviews(&self, panes: &Panes, plan_wss: &HashMap<String, String>) -> Vec<(String, ReviewSummary)> {
        let Ok(rd) = std::fs::read_dir(&self.reviews_dir) else { return Vec::new() };
        let mut cache = self.reviews.lock().unwrap();
        let mut seen = Vec::new();
        let mut out = Vec::new();
        for e in rd.filter_map(|e| e.ok()) {
            let name = e.file_name().to_string_lossy().into_owned();
            // The record only: not lookout's .incoming.json or .rows.json.
            if !name.ends_with(".json") || name.matches('.').count() != 1 {
                continue;
            }
            let path = e.path();
            let Ok(mtime) = e.metadata().and_then(|m| m.modified()) else { continue };
            seen.push(path.clone());
            let fresh = cache.get(&path).is_some_and(|(m, _)| *m == mtime);
            if !fresh {
                let sum = std::fs::read_to_string(&path).ok().and_then(|t| summarize_review(&t, &path));
                cache.insert(path.clone(), (mtime, sum));
            }
            let Some((_, Some(r))) = cache.get(&path) else { continue };
            let Some(ws) = review_ws(panes, r, plan_wss) else { continue };
            out.push((ws, r.clone()));
        }
        cache.retain(|p, _| seen.contains(p));
        out
    }

    /// Every decision, the Wake rows and the history window, for `tiles` at `now_ms`.
    pub fn build(&self, tiles: &[Tile], now_ms: u64) -> ViewsFrame {
        let panes = Panes::new(tiles);
        let mut problems = Vec::new();
        let mut decisions = hook_decisions(&self.state_dir, &panes);
        let mut plans = Vec::new();
        let mut fams = Vec::new();
        let mut plan_wss = HashMap::new();
        match self.plans.get() {
            Some(Ok(rows)) => {
                fams = families(&rows, tiles);
                // A family member's go is offered on its family's card, not
                // as a gate of its own; a gate for checks the person owes stays.
                let in_family = |slug: &str| fams.iter().any(|f| f.members.iter().any(|m| m.slug == slug));
                decisions.extend(gate_decisions(&rows, &panes).into_iter().filter(|d| match d {
                    Decision::Gate { slug, ready: true, .. } => !in_family(slug),
                    _ => true,
                }));
                for f in &fams {
                    let live: Vec<&FamilyMember> = f.members.iter().filter(|m| m.ws.is_some()).collect();
                    // A card only when a member can go: a member that only
                    // waits says so on its tile and in the next card.
                    if !f.members.iter().any(|m| m.ready) || live.is_empty() {
                        continue;
                    }
                    let home = f.members.iter().find(|m| m.role == "parent" && m.ws.is_some()).or(live.first().copied()).and_then(|m| m.ws.clone()).unwrap_or_default();
                    let since = rows
                        .iter()
                        .filter(|r| f.members.iter().any(|m| m.slug == s(r, "slug")))
                        .map(|r| u(r, "touchedAt"))
                        .max()
                        .unwrap_or(0);
                    decisions.push(Decision::Family { surface: panes.surface_in(&home), ws: home, since, parent: f.parent.clone(), members: f.members.clone() });
                }
                plans = plan_briefs(&rows, &panes);
                plan_wss = rows.iter().filter_map(|p| plan_ws(&panes, p).map(|w| (s(p, "slug"), w))).collect();
            }
            Some(Err(e)) => problems.push(e),
            None => {} // the first answer is on its way
        }
        let live_reviews = self.live_reviews(&panes, &plan_wss);
        for (ws, r) in live_reviews.iter().filter(|(_, r)| r.addressed > 0) {
            decisions.push(Decision::Review {
                surface: panes.surface_in(ws),
                ws: ws.clone(),
                since: r.since,
                id: r.id.clone(),
                title: r.title.clone(),
                plan: r.plan.clone(),
                inc: r.inc,
                addressed: r.addressed,
                open: r.open,
            });
        }
        decisions.sort_by_key(|d| d.since());
        let start = now_ms.saturating_sub(HISTORY_WINDOW.as_millis() as u64);
        // One read: a day back, so each lane knows its state at the window's start.
        let recent = history::read_since(&self.history_dir, start.saturating_sub(24 * 3600 * 1000));
        let pages = self.pages(&panes, &plans, &live_reviews);
        let reviews = review_briefs(live_reviews);

        let wake = match self.wake.get() {
            None => Vec::new(),
            Some(Ok(rows)) => rows
                .iter()
                .map(|r| WakeRow {
                    id: r.id,
                    kind: r.kind.clone(),
                    title: if r.title.is_empty() { r.locator.clone() } else { r.title.clone() },
                    dir: r.ws.clone(),
                    ws: panes.ws_for_dir(&r.ws),
                    at: crew_core::py::iso_timestamp(&r.created_at).map(|t| (t * 1000.0) as u64).unwrap_or(0),
                })
                .collect(),
            Some(Err(e)) => {
                problems.push(format!("the Wake log: {e}"));
                Vec::new()
            }
        };

        let history = recent.iter().filter(|e| e.at >= start).map(Change::from).collect();
        let (tucked, levels) = self.tucks(tiles, &decisions, &recent, now_ms, &mut problems);
        let priority = priorities(tiles, &crew_board::judgments::fresh_map(Some(now_ms as f64 / 1000.0), None), now_ms);
        // Each live workspace's branch, for search: from its pinned worktree
        // (any tile's root) where it has one, else its first tile's cwd. A
        // pane that wandered off the pin does not name the workspace's branch.
        let mut branches = std::collections::BTreeMap::new();
        let mut seen = std::collections::HashSet::new();
        for t in tiles.iter().filter(|t| !t.workspace.is_empty()) {
            if !seen.insert(t.workspace.clone()) {
                continue;
            }
            let pinned = tiles.iter().find(|x| x.workspace == t.workspace && !x.root.is_empty()).map(|x| x.root.as_str());
            let dir = pinned.unwrap_or(t.cwd.as_str());
            let br = if dir.is_empty() { String::new() } else { crate::tuck::branch_of(dir) };
            if !br.is_empty() {
                branches.insert(t.workspace.clone(), br);
            }
        }
        let pr = pr_briefs(tiles, &self.published());
        let notes = self.notes(now_ms);
        ViewsFrame { decisions, wake, history, plans, reviews, tucked, families: fams, pages, levels, priority, branches, pr, notes, problems }
    }

    /// Each live workspace's open pages: its plan (the review surface while
    /// the plan is in review), its lookout reviews with findings not yet
    /// closed (newest first), and its unanswered asks whose terminal is live.
    fn pages(&self, panes: &Panes, plans: &[PlanBrief], reviews: &[(String, ReviewSummary)]) -> Vec<NowPage> {
        let mut out = Vec::new();
        for p in plans {
            let review = p.phase == "review";
            let state = if review {
                "in review".to_string()
            } else if p.phase == "done" || (p.total > 0 && p.done == p.total) {
                "done".to_string()
            } else if p.open {
                format!("working inc {}/{}", p.n, p.total)
            } else if p.n > 0 {
                format!("next inc {}/{}", p.n, p.total)
            } else {
                p.phase.clone()
            };
            out.push(NowPage {
                ws: p.ws.clone(),
                kind: "plan".into(),
                path: if review { format!("/plan/{}.review.html", p.slug) } else { format!("/plan/{}", p.slug) },
                label: p.slug.clone(),
                state,
                waiting: review,
                since: p.touched,
                root: p.root.clone(),
            });
            // Its sealed scenarios, beside it: the state only, never their text;
            // the Sheet asks the app for the page's key when it opens the tab.
            if let Some(s) = crew_board::scenarios::standing(&p.slug) {
                out.push(NowPage {
                    ws: p.ws.clone(),
                    kind: "scenarios".into(),
                    path: format!("/scenarios/{}", p.slug),
                    label: format!("{} scenarios", p.slug),
                    state: s.state(),
                    waiting: s.needs_person(),
                    since: p.touched,
                    root: p.root.clone(),
                });
            }
        }
        let mut revs: Vec<&(String, ReviewSummary)> = reviews.iter().filter(|(_, r)| r.open + r.addressed > 0).collect();
        revs.sort_by_key(|x| std::cmp::Reverse(x.1.since));
        for (ws, r) in revs {
            let state = match (r.open, r.addressed) {
                (o, 0) => format!("{o} open"),
                (0, a) => format!("{a} to close"),
                (o, a) => format!("{o} open · {a} to close"),
            };
            out.push(NowPage {
                ws: ws.clone(),
                kind: "review".into(),
                path: format!("/review/{}", r.id),
                label: if r.inc > 0 && !r.plan.is_empty() { format!("{} inc {}", r.plan, r.inc) } else if r.title.is_empty() { r.id.clone() } else { r.title.clone() },
                state,
                waiting: r.addressed > 0,
                since: r.since,
                root: r.root.clone(),
            });
        }
        let mut asks = Vec::new();
        for e in std::fs::read_dir(&self.asks_dir).into_iter().flatten().filter_map(|e| e.ok()) {
            let name = e.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".json") else { continue };
            if !self.asks_dir.join(format!("{id}.html")).exists() {
                continue;
            }
            let Some(v) = std::fs::read_to_string(e.path()).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else { continue };
            if v.get("answer").is_some_and(|a| !a.is_null()) {
                continue;
            }
            // Only while the terminal that asked is still there.
            let surface = s(&v, "surface");
            let Some(ws) = panes.live_ws(&s(&v, "workspace")) else { continue };
            if surface.is_empty() || !panes.tiles.iter().any(|t| t.surface.eq_ignore_ascii_case(&surface)) {
                continue;
            }
            let since = e.metadata().and_then(|m| m.modified()).map(ms).unwrap_or(0);
            let q = s(&v, "header");
            asks.push(NowPage {
                ws,
                kind: "ask".into(),
                path: format!("/ask/{id}"),
                label: if q.is_empty() { "ask".into() } else { q },
                state: "waiting".into(),
                waiting: true,
                since,
                root: s(&v, "cwd"),
            });
        }
        asks.sort_by_key(|x| std::cmp::Reverse(x.since));
        out.extend(asks);
        out
    }

    /// The quieted worktrees and each live workspace's level. A muted or
    /// snoozed worktree whose workspace asked after it was quieted is woken
    /// (and saved), as is a snooze whose end has passed by `now_ms`.
    fn tucks(&self, tiles: &[Tile], decisions: &[Decision], recent: &[Entry], now_ms: u64, problems: &mut Vec<String>) -> (Vec<TuckRow>, std::collections::BTreeMap<String, String>) {
        use crate::tuck::{branch_of, root_of, Level};
        let mut entries = self.tuck.load();
        if entries.is_empty() {
            return (Vec::new(), Default::default());
        }
        // A workspace's worktree is its root: pin; without one, its first
        // agent pane's, else its first pane's: the same pane tuck_set picks.
        let mut root: HashMap<String, String> = HashMap::new();
        for t in tiles.iter().filter(|t| !t.root.is_empty()).chain(tiles.iter().filter(|t| t.agent.is_some())).chain(tiles.iter().filter(|t| t.agent.is_none())) {
            if !root.contains_key(&t.workspace) {
                root.insert(t.workspace.clone(), if t.root.is_empty() { root_of(&t.cwd) } else { t.root.clone() });
            }
        }
        let under = |path: &str| -> Vec<String> {
            let mut w: Vec<String> = root.iter().filter(|(_, r)| r.as_str() == path).map(|(ws, _)| ws.clone()).collect();
            w.sort();
            w
        };
        let asks = |ws: &[String]| -> Vec<u64> {
            decisions
                .iter()
                .filter_map(|d| match d {
                    Decision::Question { ws: w, since, .. } | Decision::Asked { ws: w, since, .. }
                        if ws.iter().any(|x| x.eq_ignore_ascii_case(w)) =>
                    {
                        Some(*since)
                    }
                    _ => None,
                })
                .collect()
        };
        let woken = |e: &crate::tuck::Entry| match e.level {
            Level::Mute => asks(&under(&e.path)).iter().any(|at| *at > e.at),
            Level::Snooze => e.until.is_none_or(|u| u <= now_ms) || asks(&under(&e.path)).iter().any(|at| *at > e.at),
            Level::Tuck => false,
        };
        let (gone, kept): (Vec<_>, Vec<_>) = entries.drain(..).partition(|e| woken(e));
        entries = kept;
        if !gone.is_empty() {
            // Under the store's lock, so a mute set meanwhile is not lost.
            if let Err(e) = self.tuck.remove(&gone) {
                problems.push(format!("could not save the wake: {e}"));
            }
        }
        let mut levels = std::collections::BTreeMap::new();
        let rows = entries
            .iter()
            .map(|e| {
                let ws = under(&e.path);
                for w in &ws {
                    levels.insert(w.clone(), e.level.as_str().to_string());
                }
                let last = recent.iter().filter(|h| ws.iter().any(|w| w.eq_ignore_ascii_case(&h.ws))).map(|h| h.at).max().unwrap_or(e.at);
                TuckRow {
                    path: e.path.clone(),
                    level: e.level,
                    at: e.at,
                    until: e.until,
                    name: if e.name.is_empty() { e.path.rsplit('/').next().unwrap_or("").to_string() } else { e.name.clone() },
                    branch: branch_of(&e.path),
                    waiting: !asks(&ws).is_empty(),
                    workspaces: ws,
                    last,
                    park: e.park.map(|p| p.as_str()),
                }
            })
            .collect();
        (rows, levels)
    }

}

/// Each live workspace's plan, the one touched last when it has several.
fn plan_briefs(rows: &[Value], panes: &Panes) -> Vec<PlanBrief> {
    let mut by_ws: HashMap<String, PlanBrief> = HashMap::new();
    for p in rows {
        let Some(ws) = plan_ws(panes, p) else { continue };
        let progress = p.get("progress").cloned().unwrap_or(Value::Null);
        let open = progress.get("open").and_then(Value::as_array).and_then(|a| a.first()).cloned();
        let next = progress.get("next").filter(|n| n.is_object()).cloned();
        let (n, title) = match (open.as_ref(), next.as_ref()) {
            (Some(o), _) => (u(o, "n"), s(o, "title")),
            (None, Some(nx)) => (u(nx, "n"), s(nx, "title")),
            _ => (0, String::new()),
        };
        let b = PlanBrief {
            ws: ws.clone(),
            slug: s(p, "slug"),
            phase: s(p, "phase"),
            done: u(&progress, "done"),
            total: u(&progress, "total"),
            n,
            open: open.is_some(),
            title,
            touched: u(p, "touchedAt"),
            root: s(p, "root"),
        };
        if by_ws.get(&ws).is_none_or(|was| was.touched <= b.touched) {
            by_ws.insert(ws, b);
        }
    }
    let mut out: Vec<PlanBrief> = by_ws.into_values().collect();
    out.sort_by(|a, b| a.ws.cmp(&b.ws));
    out
}

/// Each live workspace's newest review.
fn review_briefs(live: Vec<(String, ReviewSummary)>) -> Vec<ReviewBrief> {
    let mut by_ws: HashMap<String, ReviewBrief> = HashMap::new();
    for (ws, r) in live {
        let b = ReviewBrief { ws: ws.clone(), id: r.id, plan: r.plan, inc: r.inc, open: r.open, addressed: r.addressed, closed: r.closed, since: r.since };
        if by_ws.get(&ws).is_none_or(|was| was.since <= b.since) {
            by_ws.insert(ws, b);
        }
    }
    let mut out: Vec<ReviewBrief> = by_ws.into_values().collect();
    out.sort_by(|a, b| a.ws.cmp(&b.ws));
    out
}

/// Records the state changes the wall's poll sees that no hook reported
/// (a reply typed into a pane fires no hook, and the wall may notice a state
/// before the hook that causes it runs).
#[derive(Default)]
pub struct GapFill {
    /// Per surface: the state last seen.
    seen: Mutex<HashMap<String, String>>,
    /// Changes waiting out GAP_GRACE: (ws, surface, state, at).
    pending: Mutex<Vec<(String, String, String, u64)>>,
}

impl GapFill {
    /// Note the tiles' states; a change joins the pending list. The first
    /// sight of a pane is not a change.
    pub fn observe(&self, tiles: &[Tile], now_ms: u64) {
        let mut seen = self.seen.lock().unwrap();
        let mut pending = self.pending.lock().unwrap();
        for t in tiles.iter().filter(|t| t.agent.is_some() && history::STATES.contains(&t.state.as_str())) {
            let was = seen.insert(t.surface.clone(), t.state.clone());
            if was.is_some_and(|w| w != t.state) {
                pending.push((t.workspace.clone(), t.surface.clone(), t.state.clone(), now_ms));
            }
        }
        let live: Vec<&str> = tiles.iter().map(|t| t.surface.as_str()).collect();
        seen.retain(|s, _| live.contains(&s.as_str()));
    }

    /// When the oldest pending change is due to be written (ms).
    pub fn due(&self) -> Option<u64> {
        self.pending.lock().unwrap().iter().map(|p| p.3 + GAP_GRACE.as_millis() as u64).min()
    }

    /// Record each pending change older than GAP_GRACE unless a hook line
    /// for the same workspace and state lies within GAP_MATCH_MS of it.
    /// Returns how many lines the poll wrote.
    pub fn flush(&self, dir: &Path, now_ms: u64) -> usize {
        let grace = GAP_GRACE.as_millis() as u64;
        let due: Vec<(String, String, String, u64)> = {
            let mut pending = self.pending.lock().unwrap();
            let (due, wait): (Vec<_>, Vec<_>) = pending.drain(..).partition(|p| now_ms >= p.3 + grace);
            *pending = wait;
            due
        };
        if due.is_empty() {
            return 0;
        }
        let first = due.iter().map(|p| p.3).min().unwrap_or(now_ms);
        let known = history::read_since(dir, first.saturating_sub(GAP_MATCH_MS));
        let mut wrote = 0;
        for (ws, surface, state, at) in due {
            // A hook line names its pane when it knew it; then only that
            // pane's line counts, so another agent in the workspace does not
            // hide this one's change.
            let same_pane = |e: &Entry| e.surface.is_empty() || e.surface.eq_ignore_ascii_case(&surface);
            let reported = known.iter().any(|e| {
                e.ws.eq_ignore_ascii_case(&ws) && same_pane(e) && e.state == state && e.at.abs_diff(at) <= GAP_MATCH_MS
            });
            if reported {
                continue;
            }
            let e = Entry { at, ws, surface, state, source: "poll".into(), detail: "seen".into() };
            if history::append(dir, &e).is_ok() {
                wrote += 1;
            }
        }
        wrote
    }
}
