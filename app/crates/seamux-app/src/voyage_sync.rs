//! Keep in sync: one thread that keeps each voyage's living page up to date
//! (plan voyage-living-page). The hub pokes it when plans, charts, reviews
//! or PRs may have changed, the sweep included, and the tab pokes it when
//! Keep in sync turns on or Sync now ran. For each voyage with Keep in sync
//! on, it asks what a sync would send (voyage_app::pending, which compares
//! hashes and sends nothing). An increment done or a chart picked goes now;
//! any other change goes two minutes after it last moved. Syncs run one at
//! a time (this thread, and voyage_app's lock against Sync now), and a
//! failure waits 5, then 15, then 60 minutes before the next try.
//!
//! A sync may wait on the person (voyage_session): this thread waits with
//! it, and the other voyages' syncs queue behind. Once they say Not now, no
//! voyage is looked at until Sync now, which pokes. Neither is a failure.

use std::collections::HashMap;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How long a change sits still before it goes.
pub const DEBOUNCE: Duration = Duration::from_secs(120);
/// How long each failure in a row waits before the next try.
pub const BACKOFF: [Duration; 3] = [Duration::from_secs(5 * 60), Duration::from_secs(15 * 60), Duration::from_secs(60 * 60)];
/// The longest the thread sleeps with nothing due.
const IDLE: Duration = Duration::from_secs(300);
/// Pokes come in bursts (a plan writes several files): gather them.
const GATHER: Duration = Duration::from_secs(3);

/// One voyage's place in the schedule.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct State {
    /// The change last seen (voyage_app::pending's fingerprint), and when
    /// it last moved.
    print: String,
    since: Option<Instant>,
    /// Failures in a row, and when the next try may go.
    fails: u32,
    retry: Option<Instant>,
}

/// What to do for a voyage now.
#[derive(Debug, PartialEq)]
pub enum Act {
    Idle,
    Sync,
    Wait(Instant),
}

impl State {
    /// Whether a failure is still waiting out its backoff at `now`.
    pub fn held(&self, now: Instant) -> Option<Instant> {
        self.retry.filter(|r| now < *r)
    }

    /// Decide from what a sync would send now: None is up to date.
    pub fn decide(&mut self, pending: Option<(String, bool)>, now: Instant) -> Act {
        let Some((print, at_once)) = pending else {
            // Up to date, however it got there (Sync now included): no backoff.
            *self = State::default();
            return Act::Idle;
        };
        if print != self.print || self.since.is_none() {
            self.print = print;
            self.since = Some(now);
        }
        if let Some(r) = self.held(now) {
            return Act::Wait(r);
        }
        if at_once {
            return Act::Sync;
        }
        let due = self.since.unwrap_or(now) + DEBOUNCE;
        if now >= due { Act::Sync } else { Act::Wait(due) }
    }

    /// A sync (or the reading before it) failed at `now`; answers when the
    /// next try may go.
    pub fn failed(&mut self, now: Instant) -> Instant {
        self.fails += 1;
        let r = now + BACKOFF[(self.fails as usize - 1).min(BACKOFF.len() - 1)];
        self.retry = Some(r);
        r
    }

    /// A sync landed.
    pub fn landed(&mut self) {
        *self = State::default();
    }
}

static POKE: OnceLock<Mutex<Sender<()>>> = OnceLock::new();

/// Something a page reads may have changed: look again soon.
pub fn poke() {
    if let Some(tx) = POKE.get() {
        if let Ok(tx) = tx.lock() {
            let _ = tx.send(());
        }
    }
}

/// Start the thread, once.
pub fn start() {
    let (tx, rx) = channel();
    if POKE.set(Mutex::new(tx)).is_err() {
        return;
    }
    std::thread::spawn(move || {
        let mut states: HashMap<String, State> = HashMap::new();
        let mut next: Option<Instant> = Some(Instant::now());
        loop {
            let wait = next.map(|n| n.saturating_duration_since(Instant::now())).unwrap_or(IDLE).min(IDLE);
            match rx.recv_timeout(wait) {
                Ok(()) => {
                    std::thread::sleep(GATHER);
                    while rx.try_recv().is_ok() {}
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            next = pass(&mut states);
        }
    });
}

/// One look at every voyage kept in sync; answers when the next is due.
fn pass(states: &mut HashMap<String, State>) -> Option<Instant> {
    if crate::voyage_app::resting() {
        return None;
    }
    let keeping = crew_store::voyage::keeping().unwrap_or_default();
    states.retain(|k, _| keeping.iter().any(|v| &v.slug == k));
    let mut next: Option<Instant> = None;
    let mut soonest = |t: Instant| next = Some(next.map_or(t, |n| n.min(t)));
    for v in keeping {
        let st = states.entry(v.slug.clone()).or_default();
        let now = Instant::now();
        if let Some(r) = st.held(now) {
            soonest(r);
            continue;
        }
        let pending = match crate::voyage_app::pending(&v.slug) {
            Ok(p) => p,
            Err(why) => {
                let _ = crew_store::voyage::sync_failed(&v.slug, &why);
                soonest(st.failed(now));
                continue;
            }
        };
        match st.decide(pending, now) {
            // Up to date: a failure the last look kept no longer holds.
            Act::Idle if !v.sync_error.is_empty() => {
                let _ = crew_store::voyage::synced(&v.slug, &[], &[], false);
            }
            Act::Idle => {}
            Act::Wait(t) => soonest(t),
            Act::Sync => match crate::voyage_app::sync(&v.slug, false, false) {
                // Not now: the change keeps its place for the next poke.
                Ok(r) if r["held"] == true => {}
                // sync keeps the failure on the voyage itself, for the tab.
                Ok(r) if r["error"].is_null() => st.landed(),
                _ => soonest(st.failed(Instant::now())),
            },
        }
    }
    next
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(print: &str, now: bool) -> Option<(String, bool)> {
        Some((print.to_string(), now))
    }

    #[test]
    fn a_change_waits_until_it_sits_still() {
        let t0 = Instant::now();
        let mut s = State::default();
        assert_eq!(s.decide(p("a", false), t0), Act::Wait(t0 + DEBOUNCE));
        assert_eq!(s.decide(p("a", false), t0 + Duration::from_secs(60)), Act::Wait(t0 + DEBOUNCE), "the same change keeps its clock");
        let t1 = t0 + Duration::from_secs(100);
        assert_eq!(s.decide(p("b", false), t1), Act::Wait(t1 + DEBOUNCE), "it moved again: two minutes from now");
        assert_eq!(s.decide(p("b", false), t1 + DEBOUNCE), Act::Sync);
        assert_eq!(s.decide(None, t1 + DEBOUNCE), Act::Idle);
        assert_eq!(s, State::default());
    }

    #[test]
    fn an_increment_done_or_a_pick_goes_now() {
        let t0 = Instant::now();
        let mut s = State::default();
        assert_eq!(s.decide(p("a", false), t0), Act::Wait(t0 + DEBOUNCE));
        assert_eq!(s.decide(p("b", true), t0 + Duration::from_secs(1)), Act::Sync);
    }

    #[test]
    fn failures_back_off_five_fifteen_then_sixty_minutes() {
        let t0 = Instant::now();
        let mut s = State::default();
        let m = |n: u64| Duration::from_secs(n * 60);
        assert_eq!(s.failed(t0), t0 + m(5));
        assert_eq!(s.decide(p("a", true), t0 + m(1)), Act::Wait(t0 + m(5)), "even a change that would go now waits out the backoff");
        assert_eq!(s.decide(p("a", true), t0 + m(5)), Act::Sync);
        assert_eq!(s.failed(t0 + m(5)), t0 + m(20));
        assert_eq!(s.failed(t0 + m(20)), t0 + m(80));
        assert_eq!(s.failed(t0 + m(80)), t0 + m(140), "an hour from the fourth failure on");
        s.landed();
        assert_eq!(s.held(t0 + m(81)), None);
        assert_eq!(s.failed(t0), t0 + m(5), "a landed sync starts the count again");
        assert_eq!(s.decide(None, t0 + m(1)), Act::Idle, "up to date (Sync now landed): the backoff goes");
        assert_eq!(s.held(t0 + m(1)), None);
    }

    #[test]
    fn a_poke_before_start_is_dropped() {
        poke();
    }
}
