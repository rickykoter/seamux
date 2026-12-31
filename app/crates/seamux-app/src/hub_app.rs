//! The hub: one thread that hears what changed (crew_core::watch) and only
//! then looks again. It ticks the wall, passes the banners, and builds the
//! views; nothing here runs on a timer of its own. What has no event (a held
//! banner going out, a reminder, a snooze ending, a pane gone quiet that may
//! have been ended with Esc) is a moment the watcher wakes it at. The views are
//! built only while the window can be seen, or when one of those is due.

use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crew_core::backend::tmux::TmuxBackend;
use crew_core::watch::{Folder, Full, Watch};
use crate::rt::AppHandle;
use seamux_ipc::Emitter;

static WATCH: OnceLock<Watch> = OnceLock::new();

/// Wake the hub for `key` (a command changed something it shows).
pub fn wake(key: &str) {
    if let Some(w) = WATCH.get() {
        w.wake(key);
    }
}

/// Hear when `pid`, a command a companion shell runs, ends.
pub fn watch_job(pid: u32) {
    if let (Some(w), Ok(pid)) = (WATCH.get(), i32::try_from(pid)) {
        w.exit("jobs", pid);
    }
}

/// Have the hub read everything again (the Mac woke).
pub fn ask() {
    if let Some(w) = WATCH.get() {
        w.ask();
    }
}

/// A file in crew's state folder that changes what the hub shows. Not the
/// act- and done- marks: hooks write those at every tool use.
pub fn crew_file(name: &str) -> bool {
    const PREFIXES: [&str; 6] = ["pane-", "question-", "asked-", "blocked-", "note-", "held-"];
    PREFIXES.iter().any(|p| name.starts_with(p)) || name == "board-sidebar.json" || name == "judgments.json"
}

/// A hook's mark of a tool use in a pane. The hub does nothing for it but
/// tell the page, whose shell strip looks for a background shell started.
pub fn act_file(name: &str) -> bool {
    name.starts_with("act-")
}

/// A worktree's PR list, as crew-sync writes it (crew_core::prs::path):
/// Lookout's PR list reads it.
pub fn prs_file(name: &str) -> bool {
    name.starts_with("prs-") && name.ends_with(".json")
}

/// What the page is told, for the keys that changed: each event names what
/// the page reads again instead of asking on a timer. Only while the window
/// shows; a hidden page reads everything again as it comes back.
pub fn page_events(keys: &std::collections::BTreeSet<String>, full: bool) -> Vec<&'static str> {
    let has = |k: &str| full || keys.contains(k);
    let mut out = Vec::new();
    if has("crew") {
        out.push("hub:panes");
    }
    // Only the shell strip reads for a tool use; the banners do not (review f5).
    if has("acts") {
        out.push("hub:acts");
    }
    if has("reg") {
        out.push("hub:reg");
    }
    if has("landings") {
        out.push("hub:landings");
    }
    if has("reviews") || has("landings") || has("prs") {
        out.push("hub:reviews");
    }
    // A chart's comments, picks or versions, a room added, news heard.
    if has("charts") || has("chart-rooms") || has("chart-news") {
        out.push("hub:charts");
    }
    out
}

/// chartroom's home: its rooms list (a room added or dropped) and its seen
/// files (news a session heard). Watched once, from the start.
fn chart_home(w: &Watch) {
    let home = std::path::PathBuf::from(crew_store::paths::Paths::from_env().chartroom);
    w.folders("chart-rooms", vec![Folder::new(home.clone(), |n| n == "rooms.json")]);
    w.folders("chart-news", vec![Folder::new(home.join("seen"), |n| n.ends_with(".json"))]);
}

/// Each room's charts (chart.json, threads.json, deep), for the rooms
/// chartroom lists now: called again when rooms.json changes. Registering
/// wakes "charts" once, never "chart-rooms", so it cannot loop.
fn chart_rooms_watch(w: &Watch) {
    let home = crew_store::paths::Paths::from_env().chartroom;
    let rooms = crew_store::stores::chart_rooms(&home);
    w.folders("charts", rooms.into_iter().map(|(_, dir, _)| Folder::new(dir, |n: &str| n.ends_with(".json")).deep()).collect());
}

/// Keys that change only what a page reads for itself: told to the page,
/// and nothing the hub builds is read again for them.
pub fn page_only(key: &str) -> bool {
    matches!(key, "acts" | "prs" | "charts" | "chart-rooms" | "chart-news")
}

/// Keys that change only the panes' signals (a bell, a command ended): the
/// wall looks, and the banners and views are left alone.
pub fn wall_only(key: &str) -> bool {
    matches!(key, "signals" | "jobs" | "bells")
}

/// How long after a bell or a command's end the wall looks. A shell running
/// one short command after another costs a look this often, not one each, and
/// a bell in the pane the person is in is heard (pty_seen) before it shows.
const SETTLE: Duration = Duration::from_secs(1);

/// The moment to look: the one already set, unless it has passed.
fn settle(look: &mut Option<SystemTime>, now: SystemTime) -> SystemTime {
    *look.insert(look.filter(|t| *t > now).unwrap_or(now + SETTLE))
}

/// What to watch, and under which key.
fn folders(w: &Watch) {
    let any = |_: &str| true;
    let json = |n: &str| n.ends_with(".json");
    w.folders("crew", vec![Folder::new(crew_core::status::pane_dir(), crew_file)]);
    w.folders("acts", vec![Folder::new(crew_core::status::pane_dir(), act_file)]);
    w.folders("prs", vec![Folder::new(crew_core::status::pane_dir(), prs_file)]);
    let (state, keys, sealed) = crew_core::plan_rows::folders();
    w.folders("plans", vec![Folder::new(state, json), Folder::new(keys, |n| n.ends_with(".spec.json")), Folder::new(sealed, json).deep()]);
    w.folders("reviews", vec![Folder::new(crew_board::review::reviews_dir(), json)]);
    chart_home(w);
    chart_rooms_watch(w);
    w.folders("asks", vec![Folder::new(crew_board::ask::asks_dir(), any)]);
    w.folders("history", vec![Folder::new(crew_core::history::dir(), any)]);
    w.folders("notes", vec![Folder::new(crew_core::notifications::dir(), any)]);
    // What the board shows besides: a landing's stage, an armed resume.
    w.folders("landings", vec![Folder::new(crew_core::landing::home().join("landings"), json).deep()]);
    let resume = crew_board::state::resume_file();
    if let (Some(dir), Some(name)) = (resume.parent(), resume.file_name()) {
        let name = name.to_string_lossy().into_owned();
        w.folders("resume", vec![Folder::new(dir, move |n| n == name)]);
    }
    let tuck = seamux_app::tuck::Store::live().file;
    if let (Some(dir), Some(name)) = (tuck.parent(), tuck.file_name()) {
        let name = name.to_string_lossy().into_owned();
        w.folders("tuck", vec![Folder::new(dir, move |n| n == name)]);
    }
}

fn ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The soonest moment something is due with no change to hear of.
pub fn due(parts: &[Option<u64>]) -> Option<u64> {
    parts.iter().flatten().min().copied()
}

/// The least time between two moments the hub sets itself. Every part says
/// a moment after now; one that does not is a bug, and must cost a wake a
/// second at worst, never a loop (review f1).
pub const FLOOR_MS: u64 = 1_000;

/// `t`, but never sooner than FLOOR_MS from `now`.
pub fn not_before(t: u64, now: u64) -> u64 {
    t.max(now + FLOOR_MS)
}

/// When a working pane in `dir` next needs its screen read for an Esc.
fn quiet_due(dir: &Path, now: u64) -> Option<u64> {
    crew_core::status::quiet_due(&crew_core::status::all(dir), |k| crew_core::status::activity(dir, k), now)
}

/// Start the hub, on the app's tmux.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        crew_core::macos::set_utility_qos();
        crate::notify_app::setup(&app);
        crate::board_app::start(app.clone());
        let (w, rx) = match Watch::start_with_burst(crew_core::watch::SWEEP, Duration::from_millis(250)) {
            Ok(x) => x,
            Err(e) => return eprintln!("seamux: no watcher, so nothing in the app will update: {e}"),
        };
        let _ = WATCH.set(w.clone());
        let wall = loop {
            match crate::wall_app::tmux_wall() {
                Ok(wall) => break wall,
                Err(e) => {
                    eprintln!("seamux: hub: no backend yet: {e}");
                    std::thread::sleep(Duration::from_secs(5));
                }
            }
        };
        let tmux = TmuxBackend::default();
        tmux.follow(&w, "reg");
        tmux.follow_bells(&w, "bells");
        TmuxBackend::enable_live_cache(tmux.dir().to_path_buf());
        crew_core::githead::enable_live_cache();
        let mut server = tmux.server_pid();
        folders(&w);
        let mut banners = crate::notify_app::Banners::new();
        // The views read deep-plan and the Wake first, which can take seconds:
        // made beside the hub, so the wall and banners do not wait (review f2).
        let made: std::sync::Arc<std::sync::Mutex<Option<crate::views_app::Views>>> = Default::default();
        let m = made.clone();
        std::thread::spawn(move || {
            crew_core::macos::set_utility_qos();
            *m.lock().unwrap_or_else(|p| p.into_inner()) = Some(crate::views_app::Views::new());
            wake("views");
        });
        let crew = crew_core::status::pane_dir();
        let mut first = true;
        // When the wall next looks for a bell or a command's end.
        let mut look: Option<SystemTime> = None;
        while let Ok(wake) = rx.recv() {
            if crate::shell::window_shows() {
                for e in page_events(&wake.keys, wake.full.is_some()) {
                    let _ = app.emit(e, ());
                }
            }
            // A room added or dropped: watch the rooms chartroom lists now.
            if wake.keys.contains("chart-rooms") {
                chart_rooms_watch(&w);
            }
            // What a voyage's living page reads may have moved (the sweep
            // included): its scheduler looks, and syncs what it must.
            if wake.full.is_some() || ["plans", "charts", "reviews", "prs"].iter().any(|k| wake.keys.contains(*k)) {
                crate::voyage_sync::poke();
            }
            if wake.full.is_some() || wake.keys.contains("reg") || wake.keys.contains("seen") {
                crate::sync_watch::poke();
            }
            if wake.full.is_some() || wake.keys.contains("tuck") {
                crate::park_watch::poke();
            }
            if wake.full.is_some() || wake.keys.contains("crew") || wake.keys.contains("resume") {
                crate::resume_watch::poke();
            }
            if wake.keys.contains("signals") {
                look = None;
                crate::wall_app::invalidate_signals();
            }
            if wake.keys.contains("jobs") || wake.keys.contains("bells") {
                // The first moment stands: a pane that keeps ringing must not
                // put the look off for good.
                w.at("signals", Some(settle(&mut look, SystemTime::now())));
            }
            // A tool use, a PR list or a chart alone changes nothing the hub
            // shows: told to the page above, and the deadline already set
            // stands. A bell or an ended command changes the wall alone.
            if wake.full.is_none() && wake.keys.iter().all(|k| page_only(k) || wall_only(k)) {
                if wake.keys.contains("signals") {
                    crate::wall_app::tick(&app, &wall);
                }
                continue;
            }
            let now = ms(SystemTime::now());
            let due_now = wake.keys.contains("due");
            // The server ended, or one started: follow the one there now.
            if wake.keys.contains("reg") || wake.full.is_some() {
                TmuxBackend::invalidate_cache();
                crate::wall_app::invalidate_signals();
                let pid = tmux.server_pid();
                if pid != server {
                    server = pid;
                    tmux.follow(&w, "reg");
                }
            }
            // A moment came: a pane gone quiet among what was due, whose
            // screen says whether Esc ended its turn (settle_quiet reads only
            // panes quiet that long, and each at most once a minute).
            if due_now {
                crew_board::state::settle_quiet();
            }
            crate::wall_app::tick(&app, &wall);
            banners.pass(&app, first || wake.full.is_some() || wake.keys.contains("reg"));
            let mut views = made.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(views) = views.as_mut() {
                views.flush();
                let seen = crate::shell::window_shows();
                if seen || due_now || matches!(wake.full, Some(Full::Sweep | Full::Slept)) {
                    views.pass(&app);
                }
                // The board too: nobody sees it while the window is hidden, and
                // it is built again when the window comes back ("seen").
                if seen {
                    crate::board_app::wanted();
                }
            }
            let views_due = views.as_ref().and_then(|v| v.due());
            drop(views);
            first = false;
            let next = due(&[banners.due(), views_due, quiet_due(&crew, now)]);
            w.at("due", next.map(|t| UNIX_EPOCH + Duration::from_millis(not_before(t, now))));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_files_that_change_what_shows_wake_it() {
        for n in ["pane-ABC.json", "question-W1.json", "asked-W1", "blocked-P.json", "note-1.json", "held-P.json", "board-sidebar.json", "judgments.json"] {
            assert!(crew_file(n), "{n}");
        }
        for n in ["act-ABC", "done-ABC", "gh-1f2e.json", "prs-9a.json", "sync-stamp", "board-intent.log"] {
            assert!(!crew_file(n), "{n}: written all the time, or by the board for itself");
        }
    }

    #[test]
    fn the_page_hears_what_it_used_to_ask_for() {
        let k = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<std::collections::BTreeSet<_>>();
        assert_eq!(page_events(&k(&["acts"]), false), vec!["hub:acts"], "a tool use is not a record change (review f5)");
        assert_eq!(page_events(&k(&["crew"]), false), vec!["hub:panes"]);
        assert_eq!(page_events(&k(&["reg"]), false), vec!["hub:reg"]);
        assert_eq!(page_events(&k(&["landings"]), false), vec!["hub:landings", "hub:reviews"]);
        assert_eq!(page_events(&k(&["reviews"]), false), vec!["hub:reviews"]);
        assert_eq!(page_events(&k(&["prs"]), false), vec!["hub:reviews"], "crew-sync's PR lists (review f3)");
        assert!(prs_file("prs-0a1b.json") && !prs_file("gh-0a1b.json") && !crew_file("prs-0a1b.json"));
        assert!(page_events(&k(&["plans", "notes", "due"]), false).is_empty(), "nothing the page polled for");
        assert_eq!(page_events(&k(&[]), true).len(), 6, "a sweep tells it all");
        assert_eq!(page_events(&k(&["charts"]), false), vec!["hub:charts"]);
        assert_eq!(page_events(&k(&["chart-rooms"]), false), vec!["hub:charts"], "a room added, or news heard");
        assert_eq!(page_events(&k(&["chart-news"]), false), vec!["hub:charts"]);
        assert!(page_only("charts") && page_only("chart-rooms") && page_only("chart-news") && page_only("acts") && !page_only("crew") && !page_only("plans"));
        assert!(act_file("act-ABC") && !act_file("pane-ABC.json") && !crew_file("act-ABC"));
    }

    #[test]
    fn a_bell_or_an_ended_command_is_the_walls_alone() {
        assert!(wall_only("signals") && wall_only("jobs") && wall_only("bells"));
        assert!(!wall_only("crew") && !wall_only("reg") && !wall_only("acts") && !page_only("signals"));
    }

    #[test]
    fn a_pane_that_keeps_ringing_does_not_put_the_look_off() {
        let (t0, mut look) = (UNIX_EPOCH + Duration::from_secs(100), None);
        let first = settle(&mut look, t0);
        assert_eq!(first, t0 + SETTLE);
        assert_eq!(settle(&mut look, t0 + SETTLE / 2), first, "a second bell changes nothing");
        assert_eq!(settle(&mut look, first), first + SETTLE, "one after the look sets the next");
    }

    #[test]
    fn a_moment_in_the_past_is_put_a_second_off() {
        assert_eq!(not_before(500, 10_000), 10_000 + FLOOR_MS);
        assert_eq!(not_before(20_000, 10_000), 20_000);
    }

    #[test]
    fn the_soonest_due_wins_and_nothing_due_is_no_moment() {
        assert_eq!(due(&[None, Some(30), None, Some(10)]), Some(10));
        assert_eq!(due(&[None, None]), None);
    }

    /// Idle: an hour with nothing written wakes the hub only to sweep.
    #[test]
    fn an_idle_hub_wakes_only_for_the_sweep() {
        let d = std::env::temp_dir().join(format!("sx-hub-idle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let (w, rx) = Watch::start_with(Duration::from_millis(400)).unwrap();
        w.folders("crew", vec![Folder::new(&d, crew_file)]);
        let first: crew_core::watch::Wake = rx.recv_timeout(Duration::from_secs(20)).unwrap();
        assert!(first.keys.contains("crew"), "it wakes once watched");
        // Hooks at work in a quiet pane: tool marks only.
        for i in 0..50 {
            std::fs::write(d.join(format!("act-P{i}")), "").unwrap();
            std::fs::write(d.join(format!("done-P{i}")), "").unwrap();
        }
        let mut wakes = Vec::new();
        let end = std::time::Instant::now() + Duration::from_millis(2_100);
        while let Some(left) = end.checked_duration_since(std::time::Instant::now()) {
            if let Ok(x) = rx.recv_timeout(left) {
                wakes.push(x);
            }
        }
        let _ = std::fs::remove_dir_all(&d);
        assert!(!wakes.is_empty() && wakes.iter().all(|x| x.full == Some(Full::Sweep) && x.keys.is_empty()), "{wakes:?}");
    }
}
