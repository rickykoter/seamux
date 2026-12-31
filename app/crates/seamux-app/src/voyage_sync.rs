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
//!
//! Each place a voyage goes to has a thread of its own (claude.ai, and
//! Notion since plan voyage-connections), so one that waits on the person
//! holds up no other.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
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

/// What a voyage's sync would send, as `voyage_app::pending` answers it.
type Pending = Result<Option<(String, bool)>, String>;

/// A place the voyages are kept in sync with.
struct Place {
    /// Not now rests it.
    resting: fn() -> bool,
    /// The voyages it keeps, and whether each holds a failure.
    keeping: fn() -> Vec<(String, bool)>,
    pending: fn(&str) -> Pending,
    sync: fn(&str) -> Result<serde_json::Value, String>,
    failed: fn(&str, &str),
    /// Up to date: a failure kept before no longer holds.
    fine: fn(&str),
    /// What made syncs fail was put right: the backoffs go.
    fresh: AtomicBool,
}

static CLAUDE: Place = Place {
    resting: crate::voyage_app::resting,
    keeping: || crew_store::voyage::keeping().unwrap_or_default().into_iter().map(|v| (v.slug, !v.sync_error.is_empty())).collect(),
    pending: crate::voyage_app::pending,
    sync: |s| crate::voyage_app::sync(s, false, false),
    failed: |s, why| {
        let _ = crew_store::voyage::sync_failed(s, why);
    },
    fine: |s| {
        let _ = crew_store::voyage::synced(s, &[], &[], false);
    },
    fresh: AtomicBool::new(false),
};

static NOTION: Place = Place {
    resting: crate::voyage_notion_app::resting,
    keeping: crate::voyage_notion_app::keeping,
    pending: crate::voyage_notion_app::pending,
    sync: |s| crate::voyage_notion_app::sync(s, false),
    failed: |s, why| {
        let _ = crew_store::places::failed(s, crew_store::places::NOTION, why);
    },
    fine: |s| {
        let _ = crew_store::places::synced(s, crew_store::places::NOTION);
    },
    fresh: AtomicBool::new(false),
};

static POKE: OnceLock<Mutex<Vec<Sender<()>>>> = OnceLock::new();

/// Something a page reads may have changed: look again soon.
pub fn poke() {
    if let Some(tx) = POKE.get() {
        for tx in tx.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            let _ = tx.send(());
        }
    }
}

/// Notion works again (a check passed, or it was set up anew): every
/// voyage's sync may go at once.
pub fn notion_fresh() {
    NOTION.fresh.store(true, Ordering::Relaxed);
    poke();
}

/// Start the threads, once.
pub fn start() {
    let ((a, claude), (b, notion)) = (channel(), channel());
    if POKE.set(Mutex::new(vec![a, b])).is_err() {
        return;
    }
    keep(&CLAUDE, claude);
    keep(&NOTION, notion);
}

fn keep(place: &'static Place, rx: Receiver<()>) {
    std::thread::spawn(move || {
        crew_core::macos::set_background_qos();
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
            next = pass(place, &mut states);
        }
    });
}

/// One look at every voyage kept in sync; answers when the next is due.
fn pass(place: &Place, states: &mut HashMap<String, State>) -> Option<Instant> {
    if (place.resting)() {
        return None;
    }
    if place.fresh.swap(false, Ordering::Relaxed) {
        states.clear();
    }
    let keeping = (place.keeping)();
    states.retain(|k, _| keeping.iter().any(|(slug, _)| slug == k));
    let mut next: Option<Instant> = None;
    let mut soonest = |t: Instant| next = Some(next.map_or(t, |n| n.min(t)));
    for (slug, failing) in keeping {
        let st = states.entry(slug.clone()).or_default();
        let now = Instant::now();
        if let Some(r) = st.held(now) {
            soonest(r);
            continue;
        }
        let pending = match (place.pending)(&slug) {
            Ok(p) => p,
            Err(why) => {
                (place.failed)(&slug, &why);
                soonest(st.failed(now));
                continue;
            }
        };
        match st.decide(pending, now) {
            // Up to date: a failure the last look kept no longer holds.
            Act::Idle if failing => (place.fine)(&slug),
            Act::Idle => {}
            Act::Wait(t) => soonest(t),
            Act::Sync => match (place.sync)(&slug) {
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
    fn a_place_put_right_drops_its_backoffs() {
        fn place(pending: fn(&str) -> Pending) -> Place {
            Place { resting: || false, keeping: || vec![("a".into(), false)], pending, sync: |_| Ok(serde_json::json!({})), failed: |_, _| {}, fine: |_| {}, fresh: AtomicBool::new(false) }
        }
        let mut states = HashMap::new();
        let broken = place(|_| Err("no".into()));
        let due = pass(&broken, &mut states).unwrap();
        assert!(due > Instant::now() + BACKOFF[0] - Duration::from_secs(5));
        let fixed = place(|_| Ok(Some(("p".into(), true))));
        assert_eq!(pass(&fixed, &mut states), Some(due), "the backoff holds until something says otherwise");
        fixed.fresh.store(true, Ordering::Relaxed);
        assert_eq!(pass(&fixed, &mut states), None, "then it goes at once");
        assert!(!fixed.fresh.load(Ordering::Relaxed));
        let resting = Place { resting: || true, ..place(|_| panic!("looked at while it rests")) };
        assert_eq!(pass(&resting, &mut states), None);
    }

    #[test]
    fn a_poke_before_start_is_dropped() {
        poke();
    }
}
