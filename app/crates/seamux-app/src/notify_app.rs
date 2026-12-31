//! Notifications (docs/adr/0050, 0054). Nothing else posts them: hooks are
//! separate processes that cannot reach the app. So once a second the app reads the
//! pane-status files and posts when a pane starts waiting on you, finishes a
//! turn (working to idle), or has waited on you for REMIND_MS without an
//! answer. bash-guard's blocks arrive as blocked-<key>.json files in the same
//! folder: each is posted once and deleted.
//!
//! The first look only learns the states: a pane already waiting when the
//! app starts is not announced as if it had just asked.
//!
//! What a banner carries:
//! - the workspace's color as a dot (crew-color's registry, else the palette
//!   color crew-color would hash it to) and a sound per kind;
//! - the question itself, when the pane's file holds one;
//! - on a finished turn, whether it left work to review.
//!
//! What it does not do: post about the pane you are looking at (its terminal
//! has focus and the app is in front), or post twice when two things land
//! together. A finished turn is held for SETTLE_MS so a question right after
//! it replaces it, and banners of one kind due in the same tick become one.
//!
//! A click on a banner brings the app forward on that pane. A banner for a
//! single-choice AskUserQuestion also offers its options; picking one types
//! the number into the pane through crew-board's `ask::deliver`, which first
//! checks the question is still on screen.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use crew_core::backend::tmux::TmuxBackend;
use crew_core::backend::Backend;
use serde_json::Value;
use crate::rt::AppHandle;
use tauri::Emitter;
use tauri_plugin_notification::{Action, ActionType, NotificationExt};

/// A finished turn waits this long for a question to replace it, and for
/// other panes finishing with it to share one banner.
pub const SETTLE_MS: u64 = 3_000;
/// However busy, held finished turns are posted by this long after the first.
pub const SETTLE_MAX_MS: u64 = 10_000;
/// One reminder when a pane has waited on you this long.
pub const REMIND_MS: u64 = 5 * 60_000;

/// What a banner is about. Each has its own sound (macOS system sounds).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum NoteKind {
    Waiting,
    Reminder,
    Finished,
    Blocked,
    /// Someone else commented on a lookout review's pull request (pr_watch.rs).
    Comment,
    /// A check on a lookout review's pull request went red.
    CiFailed,
    /// crew-sync: a workspace's PR changed (CI, review, merged), from a note file.
    Pr,
    /// crew-digest --notify, from a note file.
    Digest,
    /// A session's prompt cache is about to lapse (cachefacts), from a note file.
    Stale,
    /// A merge landed, failed to, or waits on the person (land_watch.rs).
    Landing,
    /// A Bosun report run found something that needs the person, from a
    /// note file the Bosun's supervisor writes (crew_core::bosun::reports).
    Bosun,
    /// A PR's watch (deep-plan watch, ship-watch) stopped, hit a bound, found
    /// a red signal after the landing, or replied to a design question, from
    /// a note file `seamux notify --kind ship` writes.
    Ship,
    /// A chat pane's claude exited on its own, from a note file its relay
    /// writes (crew_core::chat::relay).
    Chat,
    /// A plan's sealed scenarios need the person: the judge hit an error, or
    /// the writer's revisions wait to be answered, from a note file
    /// `seamux notify --kind scenarios` writes (deep-plan lib/scenarios.mjs).
    Scenarios,
    /// The sync session waits for the person's OK to write a voyage's living
    /// page (voyage_session), once each time the app runs.
    Voyage,
}

impl NoteKind {
    /// The log's kind (crew_core::notifications).
    pub fn key(self) -> &'static str {
        match self {
            NoteKind::Waiting => "waiting",
            NoteKind::Reminder => "reminder",
            NoteKind::Finished => "finished",
            NoteKind::Blocked => "blocked",
            NoteKind::Comment => "pr-comment",
            NoteKind::CiFailed => "ci-failed",
            NoteKind::Pr => "pr",
            NoteKind::Digest => "digest",
            NoteKind::Stale => "stale",
            NoteKind::Landing => "landing",
            NoteKind::Bosun => "bosun",
            NoteKind::Ship => "ship",
            NoteKind::Chat => "chat",
            NoteKind::Scenarios => "scenarios",
            NoteKind::Voyage => "voyage",
        }
    }

    pub fn sound(self) -> &'static str {
        match self {
            NoteKind::Waiting => "Ping",
            NoteKind::Reminder => "Purr",
            NoteKind::Finished => "Glass",
            NoteKind::Blocked => "Basso",
            NoteKind::Comment => "Pop",
            NoteKind::CiFailed => "Sosumi",
            NoteKind::Pr => "Tink",
            NoteKind::Digest => "Submarine",
            NoteKind::Stale => "Funk",
            NoteKind::Landing => "Hero",
            NoteKind::Bosun => "Blow",
            NoteKind::Ship => "Morse",
            NoteKind::Chat => "Bottle",
            NoteKind::Scenarios => "Frog",
            NoteKind::Voyage => "Ping",
        }
    }
}

/// One pane, as a tick sees it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PaneView {
    pub id: String,
    pub ws: String,
    /// The workspace's title.
    pub title: String,
    /// The workspace's color dot (an emoji), or "".
    pub dot: String,
    pub state: String,
    pub question: Option<Value>,
    pub asked: Option<String>,
    pub review: bool,
}

impl PaneView {
    fn label(&self) -> String {
        let t = if self.title.is_empty() { "a workspace" } else { &self.title };
        if self.dot.is_empty() { t.to_string() } else { format!("{} {t}", self.dot) }
    }
}

/// One banner to post.
#[derive(Clone, Debug, PartialEq)]
pub struct Note {
    pub kind: NoteKind,
    pub title: String,
    pub body: String,
    /// The pane a click goes to.
    pub pane: String,
    pub ws: String,
    /// A single-choice question's option labels, whole: the buttons clip
    /// them, but the answer looks for the whole label on screen.
    pub options: Vec<String>,
    /// When the question was asked (its record's `at`), so a late pick can
    /// tell the question it answers is still the open one.
    pub asked_at: Option<u64>,
    /// A review banner's target (pr_watch.rs): the lookout review a click
    /// opens in the Lookout tab, and the item there ("checks", a finding,
    /// or "c<GitHub comment id>"). Empty for a pane's banner.
    pub review: String,
    pub item: String,
    /// A Bosun banner's target: the answer-log entry (a report run) a click
    /// opens in the Bosun tab. Empty otherwise.
    pub entry: String,
    /// A voyage banner's target: the voyage a click opens in the Voyages
    /// tab, at its Approve card. Empty otherwise.
    pub voyage: String,
}

fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n - 1).collect::<String>().trim_end())
    }
}

/// The open question's text, at most 160 characters, and how many more follow.
fn question_text(p: &PaneView) -> Option<String> {
    if let Some(q) = &p.question {
        let qs = q.get("questions").and_then(Value::as_array);
        let first = qs.and_then(|a| a.first()).and_then(|q| q.get("question")).and_then(Value::as_str).unwrap_or("").trim();
        if !first.is_empty() {
            let more = qs.map(|a| a.len()).unwrap_or(1).saturating_sub(1);
            let text = clip(first, 160);
            return Some(if more > 0 { format!("{text} (+{more} more)") } else { text });
        }
    }
    p.asked.as_deref().map(str::trim).filter(|a| !a.is_empty()).map(|a| clip(a, 160))
}

/// A single-choice question's option labels, and when it was asked; no
/// labels for several questions or a multi-select (one digit answers neither).
fn options_of(p: &PaneView) -> (Vec<String>, Option<u64>) {
    let Some(q) = &p.question else { return (Vec::new(), None) };
    let at = q.get("at").and_then(Value::as_u64);
    let Some([only]) = q.get("questions").and_then(Value::as_array).map(Vec::as_slice) else { return (Vec::new(), at) };
    if only.get("multiSelect").and_then(Value::as_bool).unwrap_or(false) {
        return (Vec::new(), at);
    }
    let labels: Vec<String> = only
        .get("options")
        .and_then(Value::as_array)
        .map(|o| o.iter().map(|o| o.get("label").and_then(Value::as_str).unwrap_or("").trim().to_string()).collect())
        .unwrap_or_default();
    (if labels.iter().any(String::is_empty) { Vec::new() } else { labels }, at)
}

fn note(kind: NoteKind, p: &PaneView, title: String, body: String) -> Note {
    Note { kind, title, body, pane: p.id.clone(), ws: p.ws.clone(), options: Vec::new(), asked_at: None, review: String::new(), item: String::new(), entry: String::new(), voyage: String::new() }
}

pub fn waiting(p: &PaneView) -> Note {
    let body = question_text(p).unwrap_or_else(|| "Claude needs you".into());
    let mut n = note(NoteKind::Waiting, p, format!("{} · needs you", p.label()), body);
    (n.options, n.asked_at) = options_of(p);
    n
}

pub fn reminder(p: &PaneView, waited_ms: u64) -> Note {
    let mins = (waited_ms / 60_000).max(1);
    let what = question_text(p).unwrap_or_else(|| "Claude needs you".into());
    let mut n = note(NoteKind::Reminder, p, format!("{} · still waiting", p.label()), format!("{mins} min · {what}"));
    (n.options, n.asked_at) = options_of(p);
    n
}

pub fn finished(p: &PaneView) -> Note {
    let body = if p.review { "Finished its turn · changes to review" } else { "Finished its turn · nothing new to review" };
    note(NoteKind::Finished, p, format!("{} · done", p.label()), body.into())
}

/// A blocked-<key>.json from bash-guard, as a notification. `pane` finds the
/// pane it names, for the label and the click. One that names a watch (the
/// plan's slug) is titled by the watch: its pane shares the workspace's name
/// with the person's own session.
pub fn blocked_note(v: &Value, pane: &dyn Fn(&str) -> Option<PaneView>) -> Option<Note> {
    let reason = v.get("reason").and_then(Value::as_str).filter(|r| !r.is_empty())?;
    let cmd = v.get("command").and_then(Value::as_str).unwrap_or("");
    let id = v.get("pane").and_then(Value::as_str).unwrap_or("");
    let p = pane(id).unwrap_or_else(|| PaneView { id: id.into(), ..Default::default() });
    let who = match v.get("watch").and_then(Value::as_str).filter(|w| !w.is_empty()) {
        Some(slug) => format!("{slug} watch"),
        None if p.title.is_empty() => "Claude".to_string(),
        None => p.label(),
    };
    Some(note(NoteKind::Blocked, &p, format!("{who} · blocked: {reason}"), clip(cmd, 200)))
}

/// Post every blocked file in `dir` once: read, post, delete. A file that
/// cannot be read is deleted too, so it is never retried forever.
pub fn take_blocked(dir: &Path, pane: &dyn Fn(&str) -> Option<PaneView>) -> Vec<Note> {
    let mut files: Vec<std::path::PathBuf> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("blocked-") && n.ends_with(".json")))
        .collect();
    files.sort();
    files
        .into_iter()
        .filter_map(|p| {
            let note = std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| blocked_note(&v, pane));
            let _ = std::fs::remove_file(&p);
            note
        })
        .collect()
}

/// A note-<id>.json from crew-sync, the digest or cachefacts (ADR 0087), as
/// a banner. `pane` finds the workspace's label for the title. None for a
/// kind this app does not know.
pub fn sent_note(v: &Value, pane: &dyn Fn(&str) -> Option<PaneView>) -> Option<Note> {
    let kind = match v.get("kind").and_then(Value::as_str)? {
        "pr" => NoteKind::Pr,
        "digest" => NoteKind::Digest,
        "stale" => NoteKind::Stale,
        "bosun" => NoteKind::Bosun,
        "ship" => NoteKind::Ship,
        "chat" => NoteKind::Chat,
        "scenarios" => NoteKind::Scenarios,
        _ => return None,
    };
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let title = s("title");
    if title.is_empty() {
        return None;
    }
    let p = pane(&s("pane")).unwrap_or_else(|| PaneView { id: s("pane"), ws: s("ws"), ..Default::default() });
    let ws = if p.ws.is_empty() { s("ws") } else { p.ws.clone() };
    // A Bosun banner opens its report's card; the Bosun's id rules hold for it.
    let entry = Some(s("entry")).filter(|e| kind == NoteKind::Bosun && crew_core::bosun::queue::valid_id(e)).unwrap_or_default();
    Some(Note { ws, entry, ..note(kind, &p, title, clip(&s("body"), 200)) })
}

/// Banners of one kind that are due together, as one: "3 agents finished",
/// naming them. A lone banner passes through unchanged.
pub fn merge(notes: Vec<Note>) -> Vec<Note> {
    let mut by: Vec<(NoteKind, Vec<Note>)> = Vec::new();
    for n in notes {
        match by.iter_mut().find(|(k, _)| *k == n.kind) {
            Some((_, v)) => v.push(n),
            None => by.push((n.kind, vec![n])),
        }
    }
    by.sort_by_key(|(k, _)| *k);
    by.into_iter()
        .map(|(kind, mut v)| {
            if v.len() == 1 {
                return v.remove(0);
            }
            let count = v.len();
            let title = match kind {
                NoteKind::Waiting => format!("{count} agents need you"),
                NoteKind::Reminder => format!("{count} agents are still waiting"),
                NoteKind::Finished => format!("{count} agents finished"),
                NoteKind::Blocked => format!("bash-guard blocked {count} commands"),
                // pr_watch.rs posts these one by one (post_review), never through merge.
                NoteKind::Comment => format!("{count} reviews have new comments"),
                NoteKind::CiFailed => format!("checks failed on {count} reviews"),
                NoteKind::Pr => format!("{count} pull requests changed"),
                NoteKind::Digest => format!("{count} digests"),
                NoteKind::Stale => format!("{count} sessions' caches go cold soon"),
                NoteKind::Landing => format!("{count} merges landed or need you"),
                NoteKind::Bosun => format!("{count} Bosun reports need you"),
                NoteKind::Ship => format!("{count} PR watches need you"),
                NoteKind::Chat => format!("{count} chats ended"),
                NoteKind::Scenarios => format!("{count} plans' scenarios need you"),
                NoteKind::Voyage => format!("{count} pages wait for your OK"),
            };
            // Each one's label is the part of its title before " · ".
            let mut names: Vec<&str> = Vec::new();
            for n in &v {
                // A Bosun banner is "Bosun · <report>": its name is the report.
                let name = if kind == NoteKind::Bosun { n.title.split(" · ").nth(1).unwrap_or(&n.title) } else { n.title.split(" · ").next().unwrap_or("") };
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            let body = names.join(", ");
            let first = v.remove(0);
            Note { kind, title, body, options: Vec::new(), asked_at: None, ..first }
        })
        .collect()
}

/// A pane waiting on you: since when, and whether its reminder went.
#[derive(Clone, Copy, Debug)]
struct Wait {
    since: u64,
    reminded: bool,
    /// Its reminder came due while its pane was on screen: it goes out when
    /// you look away, which wakes the hub, so it is no moment to wake at.
    looked: bool,
}

/// The notifier's memory between ticks. `tick` depends on nothing else, so
/// the rules are tested without tmux or a window.
#[derive(Default)]
pub struct Notifier {
    before: Option<HashMap<String, String>>,
    waits: HashMap<String, Wait>,
    /// Finished turns held for SETTLE_MS, and when the first and last came.
    held: Vec<Note>,
    held_first: u64,
    held_last: u64,
    /// Banners not posted because their pane was on screen, for the log;
    /// `take_skipped` empties it.
    skipped: Vec<Note>,
}

impl Notifier {
    /// When a pass next has something to post with no change to the panes:
    /// a held finish going out, or a reminder (ms since the epoch).
    pub fn due(&self) -> Option<u64> {
        let held = (!self.held.is_empty()).then(|| (self.held_last + SETTLE_MS).min(self.held_first + SETTLE_MAX_MS));
        let remind = self.waits.values().filter(|w| !w.reminded && !w.looked).map(|w| w.since + REMIND_MS).min();
        [held, remind].into_iter().flatten().min()
    }

    /// What to post at `now` (ms) for these panes. `looking` is the pane on
    /// screen in the app while it is in front: it is never posted about.
    pub fn tick(&mut self, now: u64, panes: &[PaneView], looking: Option<&str>) -> Vec<Note> {
        let seen = |id: &str| looking.is_some_and(|l| l.eq_ignore_ascii_case(id));
        let states: HashMap<String, String> = panes.iter().map(|p| (p.id.clone(), p.state.clone())).collect();
        let Some(before) = self.before.replace(states) else {
            // The first look: learn, announce nothing, remind about nothing.
            for p in panes.iter().filter(|p| p.state == "needs_input") {
                self.waits.insert(p.id.clone(), Wait { since: now, reminded: true, looked: false });
            }
            return Vec::new();
        };
        let mut out = Vec::new();
        let mut sorted: Vec<&PaneView> = panes.iter().collect();
        sorted.sort_by(|a, b| a.id.cmp(&b.id));
        for p in sorted {
            let was = before.get(&p.id).map(String::as_str);
            if p.state == "needs_input" {
                if was.is_some_and(|w| w != "needs_input") {
                    self.waits.insert(p.id.clone(), Wait { since: now, reminded: false, looked: false });
                    // A question right after a finished turn says it all.
                    self.held.retain(|n| n.pane != p.id);
                    if seen(&p.id) {
                        self.skipped.push(waiting(p));
                    } else {
                        out.push(waiting(p));
                    }
                } else if let Some(w) = self.waits.get_mut(&p.id) {
                    if !w.reminded && now.saturating_sub(w.since) >= REMIND_MS {
                        w.looked = seen(&p.id);
                        if !w.looked {
                            w.reminded = true;
                            out.push(reminder(p, now - w.since));
                        }
                    }
                }
            } else {
                self.waits.remove(&p.id);
                // Back at work before its finish was posted: that turn is old news.
                if p.state == "working" {
                    self.held.retain(|n| n.pane != p.id);
                }
                if p.state == "idle" && was == Some("working") && seen(&p.id) {
                    self.held.retain(|n| n.pane != p.id);
                    self.skipped.push(finished(p));
                } else if p.state == "idle" && was == Some("working") {
                    if self.held.is_empty() {
                        self.held_first = now;
                    }
                    self.held_last = now;
                    self.held.retain(|n| n.pane != p.id);
                    self.held.push(finished(p));
                }
            }
        }
        self.waits.retain(|id, _| panes.iter().any(|p| &p.id == id));
        // Looked at while held: you saw it finish.
        let (looked, kept): (Vec<Note>, Vec<Note>) = std::mem::take(&mut self.held).into_iter().partition(|n| seen(&n.pane));
        self.held = kept;
        self.skipped.extend(looked);
        if !self.held.is_empty()
            && (now.saturating_sub(self.held_last) >= SETTLE_MS || now.saturating_sub(self.held_first) >= SETTLE_MAX_MS)
        {
            out.append(&mut self.held);
        }
        out
    }

    /// The banners skipped since the last call (a pane on screen), oldest first.
    pub fn take_skipped(&mut self) -> Vec<Note> {
        std::mem::take(&mut self.skipped)
    }
}

/// The log's line for a note: shown, or skipped because its pane was on screen.
pub fn entry(n: &Note, shown: bool) -> crew_core::notifications::Entry {
    crew_core::notifications::Entry {
        at: 0,
        ws: n.ws.clone(),
        pane: n.pane.clone(),
        kind: n.kind.key().into(),
        title: n.title.clone(),
        body: n.body.clone(),
        shown,
        why: if shown { String::new() } else { crew_core::notifications::ON_SCREEN.into() },
        source: "app".into(),
    }
}

/// The option a performed action picked: its leading number (macOS reports
/// a button by its title, "2. Pears"; elsewhere by its id, "2"). None is a
/// click on the banner itself, or on Open.
pub fn picked(action: &str) -> Option<u32> {
    let digits: String = action.trim().chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok().filter(|n| *n >= 1)
}

/// The buttons of a banner with options. Open goes first: on macOS a click
/// on the Options menu's own button reports the first action, and that must
/// never answer the question.
pub fn actions_of(n: &Note) -> Vec<Action> {
    let mut v = vec![Action::builder("open", "Open").build()];
    for (i, l) in n.options.iter().enumerate() {
        let id = (i + 1).to_string();
        v.push(Action::builder(id.clone(), format!("{id}. {}", clip(l, 60))).build());
    }
    v
}

/// The round emoji nearest a crew-color hex, or "" for one that is not hex.
pub fn dot(hex: &str) -> &'static str {
    let h = hex.trim().trim_start_matches('#');
    let c = |i: usize| h.get(i..i + 2).and_then(|s| u8::from_str_radix(s, 16).ok()).map(|v| v as f64 / 255.0);
    let (Some(r), Some(g), Some(b)) = (c(0), c(2), c(4)) else { return "" };
    let (max, min) = (r.max(g).max(b), r.min(g).min(b));
    let (l, d) = ((max + min) / 2.0, max - min);
    let s = if d == 0.0 { 0.0 } else { d / (1.0 - (2.0 * l - 1.0).abs()) };
    if s < 0.25 || d < 0.08 {
        return if l > 0.85 { "⚪" } else { "⚫" };
    }
    let hue = 60.0
        * if max == r {
            ((g - b) / d).rem_euclid(6.0)
        } else if max == g {
            (b - r) / d + 2.0
        } else {
            (r - g) / d + 4.0
        };
    match hue {
        h if !(15.0..345.0).contains(&h) => "🔴",
        h if h < 45.0 => {
            if l < 0.28 {
                "🟤"
            } else {
                "🟠"
            }
        }
        h if h < 70.0 => "🟡",
        h if h < 165.0 => "🟢",
        h if h < 265.0 => "🔵",
        _ => "🟣",
    }
}

// --- the app ------------------------------------------------------------------

/// The pane whose terminal has focus in the app, as the page last said.
fn looking() -> &'static Mutex<Option<String>> {
    static L: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    L.get_or_init(Default::default)
}

/// The page says which pane's terminal has focus (None when none does).
#[tauri::command]
pub fn notify_looking(pane: Option<String>) {
    let pane = pane.filter(|p| !p.is_empty());
    let mut l = looking().lock().unwrap_or_else(|p| p.into_inner());
    if *l != pane {
        *l = pane;
        // A reminder held back while you looked goes out now you do not.
        crate::hub_app::wake("looking");
    }
}

/// The pane whose terminal has focus in the app now, whether or not the
/// app is in front (the update restart leaves it alone either way).
pub fn looking_at() -> Option<String> {
    looking().lock().unwrap_or_else(|p| p.into_inner()).clone()
}

/// What each posted banner points at, by its notification id.
fn posted() -> &'static Mutex<HashMap<i32, Note>> {
    static P: OnceLock<Mutex<HashMap<i32, Note>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

static NEXT_ID: AtomicI32 = AtomicI32::new(1);

fn post(app: &AppHandle, n: &Note) {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    {
        let mut p = posted().lock().unwrap_or_else(|p| p.into_inner());
        // Old banners are long off screen: keep the last hundred.
        if p.len() >= 100 {
            if let Some(&old) = p.keys().min() {
                p.remove(&old);
            }
        }
        p.insert(id, n.clone());
    }
    let extra = serde_json::json!({"id": id, "pane": n.pane, "ws": n.ws, "options": n.options, "review": n.review, "item": n.item, "entry": n.entry});
    if crate::rt::bridged_banner(n.kind.key(), &n.title, &n.body, extra) {
        return;
    }
    #[cfg(target_os = "macos")]
    if n.options.is_empty() {
        return show_plain(app, id, n);
    }
    let mut b = app.notification().builder().id(id).title(&n.title).body(&n.body).sound(n.kind.sound());
    if !n.options.is_empty() {
        // One type per pane, replaced each time: a banner reads its type's
        // actions when it is shown, and the plugin never forgets a type.
        let ty = format!("ask-{}", n.pane);
        let _ = app.notification().register_action_types(vec![ActionType::builder(ty.clone()).actions(actions_of(n)).build()]);
        b = b.action_type_id(ty);
    }
    let _ = b.show();
}

/// How long a banner with no buttons can be clicked. The library takes it out
/// of Notification Center after this, so it is long.
#[cfg(target_os = "macos")]
const PLAIN_KEEP: Duration = Duration::from_secs(24 * 3600);

/// Post a banner with no buttons and wait for its click, without the plugin
/// (ADR 0055). The plugin sets no timeout, and for such a banner the library
/// then asks for every delivered notification twice a second, on a thread of
/// the banner's own, until the banner leaves Notification Center. With a
/// timeout it only waits for the click.
#[cfg(target_os = "macos")]
fn show_plain(app: &AppHandle, id: i32, n: &Note) {
    let banner = mac_usernotifications::Notification::new().title(&n.title).message(&n.body).sound(n.kind.sound()).timeout(PLAIN_KEEP);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let handle = match banner.send().await {
            Ok(h) => h,
            Err(e) => return eprintln!("seamux: banner not posted: {e}"),
        };
        if handle.response().await.is_ok_and(|r| r.is_default_action()) {
            // Off the runtime, as the plugin's actions are.
            std::thread::spawn(move || on_action(&app, Some(id), "tap"));
        }
    });
}

/// Post a plain banner with no buttons or click target (park_watch,
/// resume_watch), using a bounded timeout on macOS so `mac-usernotifications`
/// does not spawn a 2 Hz delivered-notifications polling thread.
pub fn post_simple(app: &AppHandle, title: &str, body: &str, sound: Option<&str>) {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        let mut banner = mac_usernotifications::Notification::new().title(title).message(body).timeout(PLAIN_KEEP);
        if let Some(s) = sound {
            banner = banner.sound(s);
        }
        tauri::async_runtime::spawn(async move {
            if let Ok(h) = banner.send().await {
                let _ = h.response().await;
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut b = app.notification().builder().title(title).body(body);
        if let Some(s) = sound {
            b = b.sound(s);
        }
        let _ = b.show();
    }
}

/// The join requests posted as banners, by notification id: the share's
/// knock id each one answers (share_app.rs).
fn knocks() -> &'static Mutex<HashMap<i32, u64>> {
    static K: OnceLock<Mutex<HashMap<i32, u64>>> = OnceLock::new();
    K.get_or_init(Default::default)
}

/// The buttons of a join request's banner. Open goes first, as for a
/// question: the Options menu's own button reports the first action, and
/// that must never let anyone in.
pub fn knock_actions() -> Vec<Action> {
    vec![
        Action::builder("open", "Open").build(),
        Action::builder("share-allow", "Allow").build(),
        Action::builder("share-deny", "Deny").build(),
    ]
}

/// Which answer a join banner's action gives: Some(true) for Allow,
/// Some(false) for Deny, None for a click on the banner or on Open. macOS
/// reports a button by its title, elsewhere by its id.
pub fn knock_answer(action: &str) -> Option<bool> {
    match action.trim() {
        "share-allow" | "Allow" => Some(true),
        "share-deny" | "Deny" => Some(false),
        _ => None,
    }
}

/// Post a banner for a join request while the app is in the background:
/// who (as they named themselves) and at what level, with Allow and Deny.
/// It is logged like any banner.
pub fn post_knock(app: &AppHandle, knock: u64, name: &str, writes: bool) {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let level = if writes { "type in your pane (read-write)" } else { "watch your pane (read-only)" };
    let title = format!("{} wants to join your shared pane", clip(name, 40));
    let body = format!("They asked to {level}. The name is what they typed: only allow someone you expect.");
    let n = Note { kind: NoteKind::Waiting, title: title.clone(), body: body.clone(), pane: String::new(), ws: String::new(), options: Vec::new(),
                   asked_at: None, review: String::new(), item: String::new(), entry: String::new(), voyage: String::new() };
    crew_core::notifications::record(entry(&n, true));
    {
        let mut k = knocks().lock().unwrap_or_else(|p| p.into_inner());
        if k.len() >= 50 {
            if let Some(&old) = k.keys().min() {
                k.remove(&old);
            }
        }
        k.insert(id, knock);
    }
    posted().lock().unwrap_or_else(|p| p.into_inner()).insert(id, n);
    let _ = app.notification().register_action_types(vec![ActionType::builder("share-knock").actions(knock_actions()).build()]);
    let _ = app.notification().builder().id(id).title(&title).body(&body).sound(NoteKind::Waiting.sound()).action_type_id("share-knock").show();
}

/// Bring the app forward on the note's pane, or on its review in the Lookout tab.
fn jump(app: &AppHandle, n: &Note) {
    crate::shell::summon(app);
    if !n.voyage.is_empty() {
        let _ = app.emit("notify:voyage", serde_json::json!({"slug": n.voyage}));
        return;
    }
    if !n.entry.is_empty() {
        let _ = app.emit("notify:bosun", serde_json::json!({"entry": n.entry}));
        return;
    }
    if !n.review.is_empty() {
        let _ = app.emit("notify:review", serde_json::json!({"review": n.review, "item": n.item}));
        return;
    }
    // The Bosun's pane is on no Dock row: its own tab shows it.
    if !n.pane.is_empty() && TmuxBackend::default().kind_of_pane(&n.pane) == crew_core::bosun::KIND {
        let _ = app.emit("notify:bosun", serde_json::json!({"entry": ""}));
        return;
    }
    let _ = app.emit("notify:jump", serde_json::json!({"ws": n.ws, "pane": n.pane}));
}

/// A seamux://focus link (ADR 0086), from macOS: bring the app forward on
/// the pane it names, as a banner click does. Anything that is not a
/// well-formed focus link is ignored, and the link never does more.
pub fn open_link(app: &AppHandle, link: &str) {
    let Some((ws, pane)) = crew_core::focus::parse(link) else {
        eprintln!("seamux: ignored a link that is not seamux://focus: {}", link.chars().take(120).collect::<String>());
        return;
    };
    let pane = pane.unwrap_or_default();
    // A link that launched the app arrives before its page listens: the
    // page takes it once it does (notify_take_link).
    *pending_link().lock().unwrap_or_else(|p| p.into_inner()) = Some((crew_core::history::now_ms(), ws.clone(), pane.clone()));
    crate::shell::summon(app);
    let _ = app.emit("notify:jump", serde_json::json!({"ws": ws, "pane": pane}));
}

/// How long a focus link waits for the page to take it.
const LINK_KEEP_MS: u64 = 60_000;

fn pending_link() -> &'static Mutex<Option<(u64, String, String)>> {
    static L: OnceLock<Mutex<Option<(u64, String, String)>>> = OnceLock::new();
    L.get_or_init(Default::default)
}

/// The focus link the app was opened with, once, when it is still fresh:
/// the page asks as soon as it listens for notify:jump.
#[tauri::command]
pub fn notify_take_link() -> Option<serde_json::Value> {
    let taken = pending_link().lock().unwrap_or_else(|p| p.into_inner()).take()?;
    fresh_link(taken, crew_core::history::now_ms()).map(|(ws, pane)| serde_json::json!({"ws": ws, "pane": pane}))
}

/// A pending link's ids, unless it is older than LINK_KEEP_MS.
pub fn fresh_link((at, ws, pane): (u64, String, String), now: u64) -> Option<(String, String)> {
    (now.saturating_sub(at) <= LINK_KEEP_MS).then_some((ws, pane))
}

/// The review the Lookout tab shows while it is the tab in view, as the page last said.
fn review_looking() -> &'static Mutex<Option<String>> {
    static L: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    L.get_or_init(Default::default)
}

/// The Lookout tab says which review it shows (None when another tab is in view).
#[tauri::command]
pub fn notify_review_looking(review: Option<String>) {
    *review_looking().lock().unwrap_or_else(|p| p.into_inner()) = review.filter(|r| !r.is_empty());
}

/// A banner about a lookout review's pull request (pr_watch.rs). Recorded in
/// the notification log either way; not posted while that review is on
/// screen with the app in front.
pub fn review_note(kind: NoteKind, title: String, body: String, review: &str, item: &str) -> Note {
    Note { kind, title, body, pane: String::new(), ws: String::new(), options: Vec::new(), asked_at: None,
           review: review.into(), item: item.into(), entry: String::new(), voyage: String::new() }
}
/// A banner the app raises itself, not about a pane (land_watch.rs): logged
/// and posted, its click going to its workspace.
pub fn post_note(app: &AppHandle, n: &Note) {
    crew_core::notifications::record(entry(n, true));
    post(app, n);
}

/// The banner for a sync to `place` that waits for the person's OK: its click opens the
/// voyage at the card.
pub fn voyage_note(slug: &str, title: &str, place: &str) -> Note {
    Note { kind: NoteKind::Voyage, title: format!("{} · its page waits for your OK", clip(title, 60)),
           body: format!("Claude asks before it writes to {place}. One OK lasts until the app restarts."),
           pane: String::new(), ws: String::new(), options: Vec::new(), asked_at: None,
           review: String::new(), item: String::new(), entry: String::new(), voyage: slug.into() }
}

/// A landing's banner for workspace `ws`.
pub fn landing_note(ws: &str, title: String, body: String) -> Note {
    Note { kind: NoteKind::Landing, title, body, pane: String::new(), ws: ws.into(), options: Vec::new(), asked_at: None,
           review: String::new(), item: String::new(), entry: String::new(), voyage: String::new() }
}

pub fn post_review(app: &AppHandle, n: &Note) {
    let here = review_looking().lock().unwrap_or_else(|p| p.into_inner()).clone();
    let seen = here.as_deref() == Some(n.review.as_str()) && crate::shell::in_front(app);
    crew_core::notifications::record(entry(n, !seen));
    if !seen {
        post(app, n);
    }
}

/// Answer the note's question with option `k` if it is still the open one.
/// Otherwise, or when the answer cannot be confirmed on screen, go to the
/// pane and say why.
fn answer(app: &AppHandle, n: &Note, k: u32) {
    let fail = |why: String| {
        jump(app, n);
        let label = n.title.split(" · ").next().unwrap_or("Claude");
        let title = format!("{label} · couldn't answer");
        let note = Note { kind: NoteKind::Blocked, title, body: why, options: Vec::new(), asked_at: None, ..n.clone() };
        crew_core::notifications::record(entry(&note, true));
        post(app, &note);
    };
    let Some(label) = n.options.get(k as usize - 1) else { return fail(format!("there is no option {k}")) };
    let open = crew_core::status::read(&crew_core::status::pane_dir(), &n.pane)
        .filter(|p| p.state == "needs_input")
        .and_then(|p| p.question)
        .and_then(|q| q.get("at").and_then(Value::as_u64));
    if open.is_none() || open != n.asked_at {
        return fail("That question is no longer open".into());
    }
    let Some(target) = TmuxBackend::default().target(&n.pane).ok().flatten() else {
        return fail("The pane's session is gone".into());
    };
    let (ok, detail) = crew_board::ask::deliver(&n.pane, k, label, &crew_board::ask::Tmux { target });
    if !ok {
        fail(detail);
    }
}

fn on_action(app: &AppHandle, id: Option<i32>, action: &str) {
    let knock = id.and_then(|id| knocks().lock().unwrap_or_else(|p| p.into_inner()).remove(&id));
    if let Some(k) = knock {
        match knock_answer(action) {
            Some(allow) => crate::share_app::answer_from_banner(k, allow),
            // The banner or Open: to the app, where the pane's banner asks.
            None => crate::shell::summon(app),
        }
        return;
    }
    let Some(n) = id.and_then(|id| posted().lock().unwrap_or_else(|p| p.into_inner()).get(&id).cloned()) else { return };
    match picked(action).filter(|_| !n.options.is_empty()) {
        Some(k) => answer(app, &n, k),
        None => jump(app, &n),
    }
}

/// A workspace's dot, from its folder: the color crew-color gave it, else
/// the one crew-color would hash it to.
fn dot_for(cwd: &str) -> String {
    if cwd.is_empty() {
        return String::new();
    }
    // crew-color keys a worktree by its git top-level, not the folder it was opened in.
    let root = crew_cli::color::resolve_root(Some(cwd)).unwrap_or_else(|_| cwd.to_string());
    let hex = crew_cli::color::peek(&root).unwrap_or_else(|| crew_cli::color::hashed(&root).to_string());
    dot(&hex).to_string()
}

/// Ask for leave to post, and answer a banner's buttons: once, at launch, on
/// the tmux backend. Under the bridge no banner is shown, so none is asked
/// for or heard.
pub fn setup(app: &AppHandle) {
    if cfg!(feature = "bridge") {
        return;
    }
    // UNUserNotificationCenter posts nothing until the person allows it:
    // the first launch asks once; later launches return the saved answer.
    #[cfg(target_os = "macos")]
    if let Err(e) = notify_rust::request_auth_blocking() {
        eprintln!("seamux: notifications not authorized: {e}");
    }
    let handle = app.clone();
    let _ = app.notification().on_action(move |a| {
        let (h, id, action) = (handle.clone(), a.notification().map(|n| n.id()), a.action_id().to_string());
        // Off the plugin's thread: an answer reads the screen and waits.
        std::thread::spawn(move || on_action(&h, id, &action));
    });
}

/// The Bosun's pane as the notifier looks at it, from its pane file in `dir`.
pub fn bosun_view(dir: &Path, pane: &str, ws: &str) -> Option<PaneView> {
    let s = crew_core::status::read(dir, pane)?;
    Some(PaneView { id: pane.into(), ws: ws.into(), title: "The Bosun".into(), dot: String::new(), state: s.state, question: s.question, asked: s.asked, review: false })
}

/// Whether to say `n`, when it may be about the Bosun's pane `bosun`: not
/// that a turn of its ended, since reports and loops end turns all day and
/// a report that needs the person has a banner of its own.
pub fn bosun_note(n: &Note, bosun: &str) -> bool {
    n.kind != NoteKind::Finished || !n.pane.eq_ignore_ascii_case(bosun)
}

/// The notifier between passes: what it saw, and each workspace's dot.
pub struct Banners {
    n: Notifier,
    dots: HashMap<String, String>,
    state: std::path::PathBuf,
    t: TmuxBackend,
}

impl Banners {
    pub fn new() -> Banners {
        Banners { n: Notifier::default(), dots: HashMap::new(), state: crew_core::status::pane_dir(), t: TmuxBackend::default() }
    }

    /// When a held finish or a reminder is next due (ms), with nothing new.
    pub fn due(&self) -> Option<u64> {
        self.n.due()
    }

    /// Look at the panes once and post what is due. `fresh`: a workspace may
    /// have been recoloured, so dots are worked out again.
    pub fn pass(&mut self, app: &AppHandle, fresh: bool) {
        if fresh {
            self.dots.clear();
        }
        let (workspaces, panes) = self.t.rows().unwrap_or_default();
        let ws: HashMap<String, (String, String)> = workspaces
            .into_iter()
            .map(|w| {
                let d = self.dots.entry(w.cwd.clone()).or_insert_with(|| dot_for(&w.cwd)).clone();
                (w.id.to_ascii_uppercase(), (w.title, d))
            })
            .collect();
        let mut views: Vec<PaneView> = panes
            .into_iter()
            .filter_map(|p| {
                let s = crew_core::status::read(&self.state, &p.id)?;
                let (title, dot) = ws.get(&p.workspace.to_ascii_uppercase()).cloned().unwrap_or_default();
                Some(PaneView { id: p.id, ws: p.workspace, title, dot, state: s.state, question: s.question, asked: s.asked, review: s.review })
            })
            .collect();
        // The Bosun is in no list of rows, so it is looked at by its kind: a
        // prompt left waiting there holds up every report queued behind it.
        let bosun = self.t.kind_row(crew_core::bosun::KIND).ok().flatten().and_then(|r| bosun_view(&self.state, &r.live?, &r.ws));
        views.extend(bosun.clone());
        let on_screen = looking().lock().unwrap_or_else(|p| p.into_inner()).clone().filter(|_| crate::shell::in_front(app));
        let mut notes = self.n.tick(crew_core::history::now_ms(), &views, on_screen.as_deref());
        let mut skipped = self.n.take_skipped();
        if let Some(b) = &bosun {
            notes.retain(|n| bosun_note(n, &b.id));
            skipped.retain(|n| bosun_note(n, &b.id));
        }
        let find = |id: &str| views.iter().find(|v| v.id.eq_ignore_ascii_case(id)).cloned();
        let here = |n: &Note| on_screen.as_deref().is_some_and(|l| l.eq_ignore_ascii_case(&n.pane));
        let (seen, blocked): (Vec<Note>, Vec<Note>) = take_blocked(&self.state, &find).into_iter().partition(|n| here(n));
        notes.extend(blocked);
        skipped.extend(seen);
        // What crew-sync, the digest and cachefacts sent (ADR 0087).
        let sent: Vec<Note> = crew_core::notifications::take_notes(&self.state, crew_core::history::now_ms())
            .iter()
            .filter_map(|v| sent_note(v, &find))
            .collect();
        notes.extend(sent);
        // One line per pane, before merge: "3 agents finished" is three.
        for note in &skipped {
            crew_core::notifications::record(entry(note, false));
        }
        for note in &notes {
            crew_core::notifications::record(entry(note, true));
        }
        for note in merge(notes) {
            post(app, &note);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_join_banner_lets_in_only_on_allow() {
        assert_eq!(knock_answer("share-allow"), Some(true));
        assert_eq!(knock_answer("Allow"), Some(true), "macOS reports the title");
        assert_eq!(knock_answer("share-deny"), Some(false));
        assert_eq!(knock_answer("Deny"), Some(false));
        assert_eq!(knock_answer("open"), None);
        assert_eq!(knock_answer("tap"), None);
        assert_eq!(knock_actions()[0].id(), "open", "the menu's own button never allows");
    }
    use serde_json::json;

    fn pane(id: &str, state: &str) -> PaneView {
        PaneView { id: id.into(), ws: format!("W{id}"), title: format!("shop-{id}"), dot: "🟢".into(), state: state.into(), ..Default::default() }
    }

    fn ask(p: PaneView, q: Value) -> PaneView {
        PaneView { question: Some(q), ..p }
    }

    fn one_question() -> Value {
        json!({"at": 42, "surface": "P1", "questions": [{"question": "Which fruit?", "multiSelect": false,
               "options": [{"label": "Apples"}, {"label": "Pears"}]}]})
    }

    /// A notifier that has had its first look at `panes`.
    /// What the hub leans on: after any pass, nothing is due at or before
    /// it, or it would be woken again at once, and again (review f1).
    #[test]
    fn after_a_pass_nothing_is_due_now_whatever_was_looked_at() {
        let p = |id: &str, st: &str| pane(id, st);
        let mut n = primed(&[p("A", "working"), p("B", "idle")]);
        let mut now = 1_000;
        let steps: Vec<(Vec<PaneView>, Option<&str>)> = vec![
            (vec![p("A", "idle"), p("B", "needs_input")], None),
            (vec![p("A", "idle"), p("B", "needs_input")], Some("B")),
            (vec![p("A", "working"), p("B", "needs_input")], Some("B")),
            (vec![p("A", "idle"), p("B", "needs_input")], Some("A")),
            (vec![p("A", "idle"), p("B", "idle")], None),
            // It starts to wait while you look at it, and you go on looking.
            (vec![p("A", "idle"), p("B", "working")], Some("B")),
            (vec![p("A", "idle"), p("B", "needs_input")], Some("B")),
            (vec![p("A", "idle"), p("B", "needs_input")], Some("B")),
        ];
        for round in 0..4 {
            for (panes, looking) in &steps {
                for jump in [1, SETTLE_MS, SETTLE_MAX_MS, REMIND_MS, 3 * REMIND_MS] {
                    now += jump;
                    n.tick(now, panes, *looking);
                    n.take_skipped();
                    if let Some(d) = n.due() {
                        assert!(d > now, "round {round}: due {d} at {now}, looking at {looking:?}");
                    }
                }
            }
        }
    }

    fn primed(panes: &[PaneView]) -> Notifier {
        let mut n = Notifier::default();
        assert!(n.tick(0, panes, None).is_empty(), "the first look announces nothing");
        n
    }

    #[test]
    fn a_question_posts_with_its_text_options_and_sound() {
        let mut n = primed(&[pane("P1", "working")]);
        let out = n.tick(1_000, &[ask(pane("P1", "needs_input"), one_question())], None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].title, "🟢 shop-P1 · needs you");
        assert_eq!(out[0].body, "Which fruit?");
        assert_eq!(out[0].options, ["Apples", "Pears"]);
        assert_eq!(out[0].asked_at, Some(42));
        assert_eq!(out[0].kind.sound(), "Ping");
        assert!(n.tick(2_000, &[ask(pane("P1", "needs_input"), one_question())], None).is_empty(), "still waiting: once");
    }

    #[test]
    fn a_bosun_left_waiting_posts_and_its_finished_turns_do_not() {
        let d = std::env::temp_dir().join(format!("notify-bosun-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let say = |state: &str| crew_core::status::update(&d, "WB", "PB", "", 1, |p| {
            p.state = state.into();
            p.asked = (state == "needs_input").then(|| "Allow Claude Docs?".into());
        });
        say("working");
        let look = || bosun_view(&d, "PB", "WB").unwrap();
        let mut n = primed(&[look()]);
        say("needs_input");
        let out = n.tick(1_000, &[look()], None);
        assert_eq!((out.len(), out[0].title.as_str(), out[0].body.as_str()), (1, "The Bosun · needs you", "Allow Claude Docs?"));
        assert!(bosun_note(&out[0], "pb"));
        say("idle");
        n.tick(2_000, &[look()], None);
        let done = n.tick(2_000 + SETTLE_MAX_MS, &[look()], None);
        assert!(done.iter().all(|x| !bosun_note(x, "PB")), "{done:?}");
        assert!(bosun_note(&finished(&pane("P1", "idle")), "PB"), "another pane's finish is said");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn several_questions_or_multiselect_offer_no_buttons() {
        let two = json!({"questions": [{"question": "A?", "options": [{"label": "x"}]}, {"question": "B?", "options": []}]});
        let w = waiting(&ask(pane("P1", "needs_input"), two));
        assert_eq!(w.body, "A? (+1 more)");
        assert!(w.options.is_empty());
        let multi = json!({"questions": [{"question": "Pick", "multiSelect": true, "options": [{"label": "x"}, {"label": "y"}]}]});
        assert!(waiting(&ask(pane("P1", "needs_input"), multi)).options.is_empty());
        let asked = PaneView { asked: Some("Ship it?".into()), ..pane("P1", "needs_input") };
        assert_eq!(waiting(&asked).body, "Ship it?");
        assert_eq!(waiting(&pane("P1", "needs_input")).body, "Claude needs you");
    }

    #[test]
    fn a_finished_turn_waits_to_settle_and_says_whether_there_is_review() {
        let mut n = primed(&[pane("P1", "working")]);
        let done = PaneView { review: true, ..pane("P1", "idle") };
        assert!(n.tick(1_000, std::slice::from_ref(&done), None).is_empty(), "held");
        assert!(n.tick(3_000, std::slice::from_ref(&done), None).is_empty(), "still settling");
        let out = n.tick(4_000, &[done], None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].title, "🟢 shop-P1 · done");
        assert_eq!(out[0].body, "Finished its turn · changes to review");
        assert_eq!(out[0].kind.sound(), "Glass");
        assert!(finished(&pane("P1", "idle")).body.contains("nothing new"));
    }

    #[test]
    fn a_question_right_after_a_finished_turn_replaces_it() {
        let mut n = primed(&[pane("P1", "working")]);
        assert!(n.tick(1_000, &[pane("P1", "idle")], None).is_empty());
        let asked = PaneView { asked: Some("Merge now?".into()), ..pane("P1", "needs_input") };
        let out = n.tick(2_500, std::slice::from_ref(&asked), None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, NoteKind::Waiting);
        assert!(n.tick(10_000, &[asked], None).is_empty(), "the finished turn is never posted");
    }

    #[test]
    fn panes_finishing_together_share_one_banner() {
        let ps = |s: &str| vec![pane("P1", s), pane("P2", s), pane("P3", s)];
        let mut n = primed(&ps("working"));
        assert!(n.tick(1_000, &[pane("P1", "idle"), pane("P2", "working"), pane("P3", "idle")], None).is_empty());
        assert!(n.tick(2_000, &ps("idle"), None).is_empty(), "a new one restarts the settle");
        let out = merge(n.tick(5_000, &ps("idle"), None));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].title, "3 agents finished");
        assert_eq!(out[0].body, "🟢 shop-P1, 🟢 shop-P3, 🟢 shop-P2", "in the order they finished");
        assert_eq!(out[0].pane, "P1", "a click goes to the first");
    }

    #[test]
    fn a_steady_stream_of_finishes_still_posts_by_the_cap() {
        let ids: Vec<String> = (0..12).map(|i| format!("P{i:02}")).collect();
        let mut n = primed(&ids.iter().map(|i| pane(i, "working")).collect::<Vec<_>>());
        let mut posted = Vec::new();
        for t in 0..12usize {
            // One more pane finishes every second, so the settle never runs out.
            let now: Vec<PaneView> = ids.iter().enumerate().map(|(i, id)| pane(id, if i <= t { "idle" } else { "working" })).collect();
            posted.push((t, n.tick(1_000 + t as u64 * 1_000, &now, None)));
        }
        let first = posted.iter().find(|(_, out)| !out.is_empty()).expect("posted by SETTLE_MAX_MS");
        assert_eq!(first.0, 10, "ten seconds after the first finish");
        assert_eq!(first.1.len(), 11, "all of them, in one go");
    }

    #[test]
    fn nothing_is_posted_about_the_pane_on_screen() {
        let mut n = primed(&[pane("P1", "working"), pane("P2", "working")]);
        let out = n.tick(1_000, &[pane("P1", "needs_input"), pane("P2", "needs_input")], Some("p1"));
        assert_eq!(out.iter().map(|n| n.pane.as_str()).collect::<Vec<_>>(), ["P2"]);
        let mut n = primed(&[pane("P1", "working")]);
        assert!(n.tick(1_000, &[pane("P1", "idle")], None).is_empty());
        assert!(n.tick(2_000, &[pane("P1", "idle")], Some("P1")).is_empty(), "looked at while held");
        assert!(n.tick(9_000, &[pane("P1", "idle")], None).is_empty(), "and dropped");
    }

    #[test]
    fn what_is_skipped_on_screen_is_kept_for_the_log_and_what_is_superseded_is_not() {
        // An ask on screen and a finish on screen are skipped; one off screen is posted.
        let mut n = primed(&[pane("P1", "working"), pane("P2", "working")]);
        let out = n.tick(1_000, &[pane("P1", "needs_input"), pane("P2", "idle")], Some("P1"));
        assert!(out.is_empty());
        let s = n.take_skipped();
        assert_eq!(s.iter().map(|n| (n.pane.as_str(), n.kind)).collect::<Vec<_>>(), [("P1", NoteKind::Waiting)]);
        assert!(n.take_skipped().is_empty(), "taken once");
        // Held, then looked at: skipped.
        assert!(n.tick(1_500, &[pane("P1", "needs_input"), pane("P2", "idle")], Some("P2")).is_empty());
        assert_eq!(n.take_skipped().iter().map(|n| n.kind).collect::<Vec<_>>(), [NoteKind::Finished]);
        // Finished while on screen: skipped at once.
        let mut n = primed(&[pane("P1", "working")]);
        n.tick(1_000, &[pane("P1", "idle")], Some("P1"));
        assert_eq!(n.take_skipped().iter().map(|n| n.kind).collect::<Vec<_>>(), [NoteKind::Finished]);
        // Superseded by a question, or back to work: neither posted nor kept.
        let mut n = primed(&[pane("P1", "working")]);
        n.tick(1_000, &[pane("P1", "idle")], None);
        n.tick(1_500, &[pane("P1", "working")], None);
        assert!(n.tick(20_000, &[pane("P1", "working")], None).is_empty());
        assert!(n.take_skipped().is_empty());
        // A reminder while you look is retried, not kept.
        let mut n = primed(&[pane("P1", "working")]);
        n.tick(0, &[pane("P1", "needs_input")], None);
        n.tick(REMIND_MS, &[pane("P1", "needs_input")], Some("P1"));
        assert!(n.take_skipped().is_empty());
    }

    #[test]
    fn a_note_logs_as_its_kind_shown_or_skipped_on_screen() {
        let w = waiting(&ask(pane("P1", "needs_input"), one_question()));
        let e = entry(&w, true);
        assert_eq!((e.kind.as_str(), e.pane.as_str(), e.shown, e.why.as_str(), e.source.as_str()), ("waiting", "P1", true, "", "app"));
        assert_eq!(e.title, w.title);
        let s = entry(&w, false);
        assert_eq!((s.shown, s.why.as_str()), (false, "on screen"));
    }

    #[test]
    fn a_long_wait_is_reminded_once() {
        let mut n = primed(&[pane("P1", "working")]);
        let w = ask(pane("P1", "needs_input"), one_question());
        assert_eq!(n.tick(1_000, std::slice::from_ref(&w), None).len(), 1);
        assert!(n.tick(1_000 + REMIND_MS - 1, std::slice::from_ref(&w), None).is_empty());
        let out = n.tick(1_000 + REMIND_MS, std::slice::from_ref(&w), None);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, NoteKind::Reminder);
        assert_eq!(out[0].title, "🟢 shop-P1 · still waiting");
        assert_eq!(out[0].body, "5 min · Which fruit?");
        assert_eq!(out[0].options, ["Apples", "Pears"]);
        assert_eq!(out[0].kind.sound(), "Purr");
        assert!(n.tick(1_000 + 3 * REMIND_MS, &[w], None).is_empty(), "once");
    }

    #[test]
    fn a_reminder_waits_while_you_look_and_a_pane_waiting_at_launch_gets_none() {
        let mut n = primed(&[pane("P1", "working")]);
        let w = pane("P1", "needs_input");
        assert_eq!(n.tick(0, std::slice::from_ref(&w), None).len(), 1);
        assert!(n.tick(REMIND_MS, std::slice::from_ref(&w), Some("P1")).is_empty(), "on screen");
        assert_eq!(n.tick(REMIND_MS + 1_000, std::slice::from_ref(&w), None).len(), 1, "after you look away");
        let mut n = primed(std::slice::from_ref(&w));
        assert!(n.tick(REMIND_MS * 2, &[w], None).is_empty());
    }

    #[test]
    fn an_answer_resets_the_wait() {
        let mut n = primed(&[pane("P1", "working")]);
        n.tick(0, &[pane("P1", "needs_input")], None);
        n.tick(1_000, &[pane("P1", "working")], None);
        n.tick(2_000, &[pane("P1", "needs_input")], None);
        assert!(n.tick(REMIND_MS + 1_000, &[pane("P1", "needs_input")], None).is_empty(), "counted from the new ask");
        assert_eq!(n.tick(REMIND_MS + 2_000, &[pane("P1", "needs_input")], None).len(), 1);
    }

    #[test]
    fn a_long_label_is_clipped_on_its_button_but_kept_whole_for_the_answer() {
        let long = "x".repeat(80);
        let q = json!({"at": 1, "questions": [{"question": "Q?", "options": [{"label": long}, {"label": "b"}]}]});
        let w = waiting(&ask(pane("P1", "needs_input"), q));
        assert_eq!(w.options[0], long, "deliver looks for this on screen");
        let title = actions_of(&w)[1].title().to_string();
        assert!(title.ends_with('…') && title.chars().count() == 63, "{title}");
    }

    #[test]
    fn back_at_work_inside_the_settle_drops_the_finish() {
        let mut n = primed(&[pane("P1", "working")]);
        assert!(n.tick(1_000, &[pane("P1", "idle")], None).is_empty());
        assert!(n.tick(2_000, &[pane("P1", "working")], None).is_empty());
        assert!(n.tick(9_000, &[pane("P1", "working")], None).is_empty(), "never posted");
    }

    #[test]
    fn merge_keeps_kinds_apart_and_lone_notes_whole() {
        let a = waiting(&ask(pane("P1", "needs_input"), one_question()));
        let b = waiting(&pane("P2", "needs_input"));
        let c = finished(&pane("P3", "idle"));
        let out = merge(vec![c.clone(), a.clone(), b]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].title, "2 agents need you");
        assert!(out[0].options.is_empty(), "a merged banner answers nothing");
        assert_eq!(out[1], c);
        assert_eq!(merge(vec![a.clone()]), vec![a]);
        let none = |_: &str| None;
        let b1 = sent_note(&serde_json::json!({"kind": "bosun", "title": "Bosun · Morning report", "body": "x", "entry": "r1"}), &none).unwrap();
        let b2 = sent_note(&serde_json::json!({"kind": "bosun", "title": "Bosun · Afternoon PRs", "body": "y", "entry": "r2"}), &none).unwrap();
        let m = merge(vec![b1, b2]);
        assert_eq!((m[0].title.as_str(), m[0].body.as_str(), m[0].entry.as_str()), ("2 Bosun reports need you", "Morning report, Afternoon PRs", "r1"));
    }

    #[test]
    fn a_ship_note_is_a_watch_banner_and_two_merge_by_plan() {
        let none = |_: &str| None;
        let a = sent_note(&serde_json::json!({"kind": "ship", "title": "ship-watch · watch stopped at a bound", "body": "3 fix rounds are pushed"}), &none).unwrap();
        assert_eq!((a.kind, a.kind.key(), a.kind.sound()), (NoteKind::Ship, "ship", "Morse"));
        assert_eq!(a.body, "3 fix rounds are pushed");
        let b = sent_note(&serde_json::json!({"kind": "ship", "title": "bosun-ux · watch found a red signal after the landing", "body": "x"}), &none).unwrap();
        let m = merge(vec![a, b]);
        assert_eq!((m[0].title.as_str(), m[0].body.as_str()), ("2 PR watches need you", "ship-watch, bosun-ux"));
    }

    #[test]
    fn a_voyage_note_opens_its_voyage() {
        let n = voyage_note("chat-search", "Chat search", "Notion");
        assert!(n.body.contains("writes to Notion"));
        assert_eq!((n.kind.key(), n.voyage.as_str(), n.pane.as_str()), ("voyage", "chat-search", ""));
        assert_eq!(n.title, "Chat search · its page waits for your OK");
        assert!(n.options.is_empty(), "a banner never approves: only the card does");
    }

    #[test]
    fn a_scenarios_note_is_its_own_banner_and_two_merge_by_plan() {
        let none = |_: &str| None;
        let a = sent_note(&serde_json::json!({"kind": "scenarios", "title": "coupons · the scenario judge hit an error", "body": "timed out after 900s", "ws": "W1"}), &none).unwrap();
        assert_eq!((a.kind, a.kind.key(), a.kind.sound(), a.ws.as_str()), (NoteKind::Scenarios, "scenarios", "Frog", "W1"));
        let b = sent_note(&serde_json::json!({"kind": "scenarios", "title": "checkout · 2 scenario revisions to answer", "body": "x"}), &none).unwrap();
        let m = merge(vec![a, b]);
        assert_eq!((m[0].title.as_str(), m[0].body.as_str()), ("2 plans' scenarios need you", "coupons, checkout"));
    }

    #[test]
    fn options_become_buttons_after_open_and_picks_read_either_way() {
        let a = waiting(&ask(pane("P1", "needs_input"), one_question()));
        let acts: Vec<(String, String)> = actions_of(&a).iter().map(|x| (x.id().to_string(), x.title().to_string())).collect();
        let want: Vec<(String, String)> = [("open", "Open"), ("1", "1. Apples"), ("2", "2. Pears")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        assert_eq!(acts, want);
        assert_eq!(picked("2. Pears"), Some(2));
        assert_eq!(picked("2"), Some(2));
        assert_eq!(picked("Open"), None);
        assert_eq!(picked("tap"), None);
        assert_eq!(picked("0"), None);
    }

    #[test]
    fn crew_colors_map_to_their_dots() {
        let got: Vec<&str> = crew_cli::color::PALETTE.iter().map(|(_, h)| dot(h)).collect();
        assert_eq!(got, ["🔴", "🔴", "🟠", "🟡", "🟢", "🟢", "🔵", "🔵", "🔵", "🔵", "🔵", "🟣", "🟣", "🟣", "🟤", "⚫"]);
        assert_eq!(dot("#28B262"), "🟢", "a family shade");
        assert_eq!(dot("nope"), "");
    }

    #[test]
    fn a_blocked_file_is_posted_once_and_deleted() {
        let dir = std::env::temp_dir().join(format!("seamux-notify-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("blocked-P1.json");
        std::fs::write(&f, json!({"pane": "P1", "workspace": "W1", "reason": "force push", "command": "git push -f"}).to_string()).unwrap();
        std::fs::write(dir.join("blocked-bad.json"), "not json").unwrap();
        std::fs::write(dir.join("pane-P1.json"), "{}").unwrap();
        let find = |id: &str| (id == "P1").then(|| pane("P1", "working"));
        let n = take_blocked(&dir, &find);
        assert_eq!(n.len(), 1);
        assert_eq!(n[0].title, "🟢 shop-P1 · blocked: force push");
        assert_eq!(n[0].body, "git push -f");
        assert_eq!(n[0].pane, "P1");
        assert_eq!(n[0].kind.sound(), "Basso");
        assert!(!f.exists() && !dir.join("blocked-bad.json").exists(), "both taken");
        assert!(dir.join("pane-P1.json").exists(), "only blocked files");
        assert!(take_blocked(&dir, &find).is_empty(), "posted once");
        let _ = std::fs::remove_dir_all(&dir);
        let unknown = blocked_note(&json!({"pane": "PX", "reason": "rm -rf"}), &|_| None).unwrap();
        assert_eq!(unknown.title, "Claude · blocked: rm -rf");
    }

    #[test]
    fn a_watchs_blocked_banner_names_the_watch() {
        let v = json!({"pane": "P1", "reason": "gh pr close, edit or ready in a watch", "command": "gh pr close 5", "watch": "shop-cart"});
        let find = |id: &str| (id == "P1").then(|| pane("P1", "working"));
        let n = blocked_note(&v, &find).unwrap();
        assert_eq!(n.title, "shop-cart watch · blocked: gh pr close, edit or ready in a watch");
        assert_eq!((n.body.as_str(), n.pane.as_str()), ("gh pr close 5", "P1"), "the click still goes to its pane");
        assert_eq!(blocked_note(&v, &|_| None).unwrap().title, n.title, "a pane it can't find changes nothing");
        // Merged with another, it is still named by its watch.
        let other = blocked_note(&json!({"pane": "P1", "reason": "rm -rf", "command": "x", "watch": ""}), &find).unwrap();
        assert_eq!(other.title, "🟢 shop-P1 · blocked: rm -rf", "no watch, the pane's label");
        let m = merge(vec![n, other]);
        assert_eq!((m.len(), m[0].body.as_str()), (1, "shop-cart watch, 🟢 shop-P1"));
    }

    #[test]
    fn a_focus_link_waits_a_minute_for_the_page_and_no_longer() {
        let l = |at| (at, "W".to_string(), "P".to_string());
        assert_eq!(fresh_link(l(1_000), 1_000 + LINK_KEEP_MS), Some(("W".into(), "P".into())));
        assert_eq!(fresh_link(l(1_000), 1_001 + LINK_KEEP_MS), None);
    }

    #[test]
    fn a_sent_note_is_a_banner_of_its_kind_and_an_unknown_kind_is_not() {
        let none = |_: &str| None;
        let n = sent_note(&serde_json::json!({"kind": "pr", "title": "api", "body": "#12 CI red: build", "ws": "W"}), &none).unwrap();
        assert_eq!((n.kind, n.title.as_str(), n.body.as_str(), n.ws.as_str()), (NoteKind::Pr, "api", "#12 CI red: build", "W"));
        assert_eq!(n.kind.key(), "pr");
        assert!(sent_note(&serde_json::json!({"kind": "turn", "title": "x"}), &none).is_none());
        let b = sent_note(&serde_json::json!({"kind": "bosun", "title": "Bosun · Morning report", "body": "Pull requests: #412 waits 2 days on you", "entry": "r-1"}), &none).unwrap();
        assert_eq!((b.kind, b.entry.as_str(), b.pane.as_str()), (NoteKind::Bosun, "r-1", ""));
        let bad = sent_note(&serde_json::json!({"kind": "bosun", "title": "x", "entry": "../x"}), &none).unwrap();
        assert_eq!(bad.entry, "", "an entry id that is not an id is dropped");
        let pr = sent_note(&serde_json::json!({"kind": "pr", "title": "api", "entry": "r-1"}), &none).unwrap();
        assert_eq!(pr.entry, "", "only a Bosun banner carries an entry");
        assert!(sent_note(&serde_json::json!({"kind": "digest", "title": ""}), &none).is_none());
    }
}
