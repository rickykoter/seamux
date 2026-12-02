//! The served board's feed: one worker per server builds the ranked state
//! from cmux events, plan-state stat and a heartbeat (as `crew-board watch`
//! does) and hands each change to every /board/events subscriber. No request
//! thread waits on a build. The worker stops a minute after the last
//! subscriber leaves (the event tail and plan watcher it wakes on stay, one
//! of each per server). Each build also writes the click table, so /do
//! resolves the rows the page shows.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crew_core::pyjson;

use crate::server::{dp_state, log};
use crate::state::{self, Opts};

pub const BOARD_JS: &str = include_str!("inject/board.js");

const WAKE_EVENTS: [&str; 6] = [
    "agent.hook.Notification", "agent.hook.Stop", "workspace.created",
    "workspace.closed", "workspace.renamed", "workspace.selected",
];
const IDLE_STOP: Duration = Duration::from_secs(60);

/// CREW_BOARD_HEARTBEAT seconds (30 by default): the backstop for what no
/// event announces (CI, review and Jira state).
fn heartbeat() -> Duration {
    let h = std::env::var("CREW_BOARD_HEARTBEAT").ok().and_then(|s| s.trim().parse::<f64>().ok()).unwrap_or(30.0);
    // Clamped: a nonsense value (0, inf, 1e30) must not stop the feed.
    Duration::from_secs_f64(if h.is_finite() && h > 0.0 { h.clamp(0.1, 3600.0) } else { 30.0 })
}

/// How long to wait for a wake before building anyway.
fn next_build(heartbeat: Duration, kept_git: bool) -> Duration {
    if kept_git { heartbeat.min(state::GIT_KEEP) } else { heartbeat }
}

pub type Sub = Arc<Mutex<VecDeque<String>>>;

struct Inner {
    subs: Vec<Sub>,
    last: Option<String>,
    running: bool,
    /// The event tail and the plan watcher: started once, for the server's life.
    watching: bool,
}

pub struct Feed {
    inner: Mutex<Inner>,
    news: Condvar,
    dirty: Mutex<bool>,
    woke: Condvar,
}

pub fn feed() -> &'static Feed {
    static F: OnceLock<Feed> = OnceLock::new();
    F.get_or_init(|| Feed {
        inner: Mutex::new(Inner { subs: Vec::new(), last: None, running: false, watching: false }),
        news: Condvar::new(),
        dirty: Mutex::new(false),
        woke: Condvar::new(),
    })
}

impl Feed {
    /// A turn ended with Esc fires no hook: building the board finds it, and
    /// with no page listening nothing builds. Other things read the pane's
    /// state then (a park waits on it), so it is looked for here, for the
    /// server's life, whether or not a page has ever listened.
    pub fn settle_unseen(&self) {
        loop {
            std::thread::sleep(heartbeat());
            if self.inner.lock().unwrap_or_else(|p| p.into_inner()).subs.is_empty()
                && std::panic::catch_unwind(state::settle_quiet).is_err()
            {
                log("FAIL settling quiet panes: it panicked; trying again on the next beat");
            }
        }
    }

    /// Something the board shows changed outside the files the feed watches
    /// (a run report, crate::agents): build again.
    pub fn poke(&self) {
        self.mark_dirty();
    }

    fn mark_dirty(&self) {
        *self.dirty.lock().unwrap_or_else(|p| p.into_inner()) = true;
        self.woke.notify_all();
    }

    /// Wait for a wake or the heartbeat: true when something woke it.
    fn wait_dirty(&self, t: Duration) -> bool {
        let g = self.dirty.lock().unwrap_or_else(|p| p.into_inner());
        let (mut g, _) = self.woke.wait_timeout_while(g, t, |d| !*d).unwrap_or_else(|p| p.into_inner());
        std::mem::replace(&mut *g, false)
    }

    fn clear_dirty(&self) {
        *self.dirty.lock().unwrap_or_else(|p| p.into_inner()) = false;
    }

    pub fn subscribe(&'static self) -> Sub {
        let q: Sub = Arc::new(Mutex::new(VecDeque::new()));
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(l) = &inner.last {
            q.lock().unwrap().push_back(l.clone());
        }
        // Nobody was listening, so what is kept may be old: build again.
        let first = inner.subs.is_empty();
        inner.subs.push(q.clone());
        if first {
            self.mark_dirty();
        }
        if !inner.watching {
            inner.watching = true;
            // cmux's events wake the board only when cmux is its backend;
            // on tmux, watch_plans' pane-file and registry checks do.
            if crate::backend::kind() == crew_core::backend::Kind::Cmux {
                std::thread::spawn(move || self.tail_events());
            }
            std::thread::spawn(move || self.watch_plans());
        }
        if !inner.running {
            inner.running = true;
            self.mark_dirty();
            std::thread::spawn(move || {
                // An idle stop clears `running` itself, under the lock; a panic
                // is cleared here, so the next subscriber starts another worker.
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.work())).is_err() {
                    log("FAIL board feed worker panicked; the next subscriber restarts it");
                    self.inner.lock().unwrap_or_else(|p| p.into_inner()).running = false;
                }
            });
        }
        q
    }

    pub fn unsubscribe(&self, q: &Sub) {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).subs.retain(|s| !Arc::ptr_eq(s, q));
    }

    /// The next state line for this subscriber, or None after `t`.
    pub fn wait(&self, q: &Sub, t: Duration) -> Option<String> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if q.lock().unwrap().is_empty() {
            let _ = self.news.wait_timeout(inner, t);
        }
        q.lock().unwrap().pop_front()
    }

    fn publish(&self, line: String) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.last = Some(line.clone());
        for q in &inner.subs {
            // Each state is the whole board: a slow reader needs only the newest.
            let mut q = q.lock().unwrap();
            q.clear();
            q.push_back(line.clone());
        }
        self.news.notify_all();
    }

    fn work(&'static self) {
        let mut last_payload: Option<String> = None;
        let mut idle_since: Option<Instant> = None;
        loop {
            // A build that reused git state is followed by one that cannot have.
            let woke = self.wait_dirty(next_build(heartbeat(), state::took_kept_git()));
            {
                let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
                let nobody = inner.subs.is_empty();
                if nobody {
                    let since = *idle_since.get_or_insert_with(Instant::now);
                    if since.elapsed() > IDLE_STOP {
                        // The next page builds afresh rather than paint an old snapshot.
                        inner.last = None;
                        inner.running = false;
                        return;
                    }
                } else {
                    idle_since = None;
                }
                // A change nobody can see is left unbuilt: the next page to
                // listen marks the board dirty itself.
                if nobody {
                    // Cleared under the lock a subscriber marks under, so
                    // its mark is never the one cleared.
                    self.clear_dirty();
                    continue;
                }
            }
            if woke {
                // Coalesce a burst: created+renamed+selected arrive together.
                std::thread::sleep(Duration::from_millis(150));
                self.clear_dirty();
            }
            let built = std::panic::catch_unwind(|| state::build(&Opts { screens: false, fast: false, selected: None, fixture: None, fixture_panes: None }));
            let Ok(d) = built else {
                log("FAIL board feed build: it panicked; trying again on the next wake");
                continue;
            };
            state::write_targets(&d);
            // Rows and notifications decide whether a viewer would see a
            // change; the clock alone does not.
            let payload = pyjson::dumps(&Value::Array(vec![d["rows"].clone(), d["notes"].clone()]));
            if Some(&payload) == last_payload.as_ref() {
                continue;
            }
            last_payload = Some(payload);
            self.publish(pyjson::dumps(&d));
        }
    }

    fn tail_events(&self) {
        let mut backoff = Duration::from_secs(1);
        // Said once when the stream goes away, not on every retry.
        let mut said = false;
        loop {
            let stream = crate::cmux_cli::client().and_then(|c| {
                c.events(cmux::EventOptions {
                    names: WAKE_EVENTS.iter().map(|s| s.to_string()).collect(),
                    cursor_file: None,
                    reconnect: false,
                })
                .ok()
            });
            match stream {
                Some(events) => {
                    backoff = Duration::from_secs(1);
                    said = false;
                    for _ in events {
                        self.mark_dirty();
                    }
                    crate::cmux_cli::failed();
                }
                None => {
                    if !said {
                        log("board feed: no cmux event stream; the heartbeat carries the board");
                        said = true;
                    }
                    crate::cmux_cli::failed();
                }
            }
            std::thread::sleep(backoff);
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    }

    fn watch_plans(&self) {
        // Plan state files, the app's tucked.json (a tuck shows at once) and
        // resume.json (arming shows at once), the pane-status files and the
        // registry (a Claude that asks there is only a pane file write), the
        // notification log (a banner in the footer), and the landings (a
        // stage moving, or a retry, on the card): heard, not looked at.
        let (w, rx) = match crew_core::watch::Watch::start() {
            Ok(x) => x,
            Err(e) => return log(&format!("FAIL board feed: no watcher ({e}); the heartbeat carries the board")),
        };
        use crew_core::watch::Folder;
        let json = |n: &str| n.ends_with(".json");
        let named = |f: std::path::PathBuf| {
            let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            Folder::new(f.parent().map(std::path::Path::to_path_buf).unwrap_or_default(), move |n| n == name)
        };
        w.folders("board", vec![
            Folder::new(dp_state(), json),
            named(crate::tucked::file()),
            named(crate::state::resume_file()),
            Folder::new(crate::state::state_dir(), |n| n.starts_with("pane-") && n.ends_with(".json")),
            Folder::new(crew_core::backend::tmux::state_dir(), |n| n == "workspaces.json"),
            Folder::new(crew_core::notifications::dir(), |n| n.ends_with(".jsonl")),
            Folder::new(crew_core::landing::home().join("landings"), json).deep(),
        ]);
        // Its first wake is a change like any other: one made while the
        // folders were being registered rides on it (review f7).
        while rx.recv().is_ok() {
            // A change nobody listens for builds nothing (work()).
            if !self.inner.lock().unwrap_or_else(|p| p.into_inner()).subs.is_empty() {
                self.mark_dirty();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_build_on_kept_git_state_is_followed_once_it_has_aged() {
        let s = Duration::from_secs;
        assert_eq!(next_build(s(30), true), state::GIT_KEEP);
        assert_eq!(next_build(s(30), false), s(30));
        assert_eq!(next_build(s(1), true), s(1), "never later than the heartbeat");
    }

}
