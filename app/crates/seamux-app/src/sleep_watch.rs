//! The sleep watcher: asks a quiet chat's relay to stop its claude, which
//! gives back the 110 to 150 MB one holds while it waits. The relay decides
//! (chat::relay's sleep): only it knows whether a turn, a card, a queued
//! message or a background task still needs claude. The next message starts
//! claude again on the same session.
//!
//! A chat sleeps after a day without use, or ten minutes when its worktree
//! is hidden (tucked, or snoozed and not yet back). The Bosun never does:
//! other sessions ask it things.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use crew_core::backend::{Backend, PaneRow};
use crew_core::status;
use seamux_app::tuck::{self, Entry, Level, Store};

/// How often the chats are looked at.
const TICK: Duration = Duration::from_secs(60);
/// How long a chat on the wall is quiet before it sleeps.
pub const QUIET_MS: u64 = 24 * 3600 * 1000;
/// The same, in a hidden worktree.
pub const HIDDEN_MS: u64 = 10 * 60 * 1000;
/// The most chats put to sleep in one look: each one's SessionEnd hooks run
/// as its claude stops, and the first look after a day can find dozens.
const PER_TICK: usize = 3;

/// Whether the worktree at `root` is out of sight at `now` (ms).
fn hidden(tucked: &[Entry], root: &str, now: u64) -> bool {
    tucked.iter().filter(|e| e.path == root).any(|e| match e.level {
        Level::Tuck => true,
        Level::Snooze => e.until.is_some_and(|u| u > now),
        Level::Mute => false,
    })
}

/// The chats worth asking, each with how long it must have been quiet. A
/// pane whose hooks wrote more recently than that is not asked.
fn due(panes: &[PaneRow], files: &HashMap<String, status::Pane>, tucked: &[Entry], asleep: &dyn Fn(&str) -> bool, root_of: &dyn Fn(&str) -> String, now: u64) -> Vec<(String, u64)> {
    panes
        .iter()
        .filter_map(|p| {
            let f = files.get(&p.id.to_ascii_uppercase())?;
            if !f.is_chat() || f.agent.as_deref().unwrap_or("claude") != "claude" || f.limited.is_some() || asleep(&p.id) {
                return None;
            }
            let after = if hidden(tucked, &root_of(&p.cwd), now) { HIDDEN_MS } else { QUIET_MS };
            (now.saturating_sub(f.at) >= after).then(|| (p.id.clone(), after))
        })
        .collect()
}

/// Ask the relay at `sock`; true when the chat goes to sleep.
fn ask(sock: &Path, after_ms: u64) -> bool {
    // A refusal is an answer: it is in use, or its relay predates sleep.
    crew_core::deliver::Conn::open(sock, "app")
        .and_then(|mut c| c.call("sleep", serde_json::json!({"op": "sleep", "after_ms": after_ms})))
        .is_ok()
}

fn tick(store: &Store) {
    let t = crew_core::workspaces::tmux();
    // Workspaces with a kind (the Bosun's) are not among these.
    let Ok(panes) = t.panes(None) else { return };
    let kinded = t.kinded_ids();
    let panes: Vec<PaneRow> = panes.into_iter().filter(|p| !kinded.contains(&p.workspace.to_ascii_uppercase())).collect();
    let dir = status::pane_dir();
    let files = status::all(&dir).into_iter().map(|p| (p.key().to_ascii_uppercase(), p)).collect();
    let mut slept = 0;
    for (pane, after) in due(&panes, &files, &store.load(), &|p| status::asleep(&dir, p), &tuck::root_of, crew_core::history::now_ms()) {
        if ask(&crew_core::chat::relay::socket_path(&pane), after) {
            slept += 1;
            if slept == PER_TICK {
                return;
            }
        }
    }
}

/// The watcher's loop, started at launch.
pub fn start() {
    std::thread::spawn(|| {
        crew_core::macos::set_background_qos();
        let store = Store::live();
        loop {
            std::thread::sleep(TICK);
            tick(&store);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    fn pane(id: &str, cwd: &str) -> PaneRow {
        PaneRow { id: id.into(), workspace: "W".into(), cwd: cwd.into(), label: String::new() }
    }

    fn file(id: &str, ago: u64, edit: impl Fn(&mut status::Pane)) -> (String, status::Pane) {
        let mut p = status::Pane::new("W", id);
        (p.state, p.at, p.view) = ("idle".into(), NOW - ago, Some("chat".into()));
        edit(&mut p);
        (id.to_string(), p)
    }

    fn entry(path: &str, level: Level, until: Option<u64>) -> Entry {
        Entry { path: path.into(), level, at: 0, name: String::new(), until, park: None, workspaces: vec![] }
    }

    #[test]
    fn a_chat_is_asked_after_a_day_and_a_hidden_one_after_ten_minutes() {
        const H: u64 = 3600 * 1000;
        let panes = [pane("OLD", "/a"), pane("NEW", "/a"), pane("TUCKED", "/t"), pane("BUSY", "/t"), pane("SNOOZED", "/s"), pane("BACK", "/b"), pane("MUTED", "/m"), pane("TERM", "/a"), pane("AGY", "/a"), pane("ZZZ", "/a"), pane("LIMIT", "/a"), pane("NOFILE", "/a")];
        let files: HashMap<_, _> = [
            file("OLD", 25 * H, |_| {}),
            file("NEW", 23 * H, |_| {}),
            file("TUCKED", 11 * 60_000, |_| {}),
            file("BUSY", 9 * 60_000, |_| {}),
            file("SNOOZED", H, |_| {}),
            file("BACK", H, |_| {}),
            file("MUTED", H, |_| {}),
            file("TERM", 99 * H, |p| p.view = None),
            file("AGY", 99 * H, |p| p.agent = Some("agy".into())),
            file("ZZZ", 99 * H, |_| {}),
            file("LIMIT", 99 * H, |p| p.limited = status::Limited::from_json(&serde_json::json!({"error": "rate_limit", "session": "s", "at": 1}))),
        ].into();
        let tucked = [entry("/t", Level::Tuck, None), entry("/s", Level::Snooze, Some(NOW + 1)), entry("/b", Level::Snooze, Some(NOW - 1)), entry("/m", Level::Mute, None)];
        let got = due(&panes, &files, &tucked, &|p| p == "ZZZ", &str::to_string, NOW);
        assert_eq!(got, [("OLD".to_string(), QUIET_MS), ("TUCKED".to_string(), HIDDEN_MS), ("SNOOZED".to_string(), HIDDEN_MS)]);
    }
}
