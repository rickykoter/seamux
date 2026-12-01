//! How fast the feeds run: their usual pace while the window can be seen,
//! slower while it cannot (hidden, covered, or on another Space), and at once
//! when it comes back. Only what the window shows slows: banners, landings,
//! parking and resumes keep their own loops.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// The views feed while the window cannot be seen.
pub const VIEWS_HIDDEN: Duration = Duration::from_secs(15);
/// The wall while it cannot. Not the views' 15 s: the gap filler matches a
/// state the wall saw to a hook's line within views::GAP_MATCH_MS, and a
/// slower wall would write lines the hooks already wrote.
pub const WALL_HIDDEN: Duration = Duration::from_secs(5);

type Wake = Box<dyn Fn() + Send>;

/// Whether the window can be seen, and who to wake when it comes back.
pub struct Pace {
    seen: AtomicBool,
    wakes: Mutex<Vec<Wake>>,
}

impl Pace {
    /// Seen until something says otherwise: a window whose state is unknown
    /// must never be the one that shows old panes.
    pub const fn new() -> Pace {
        Pace { seen: AtomicBool::new(true), wakes: Mutex::new(Vec::new()) }
    }

    pub fn seen(&self) -> bool {
        self.seen.load(Ordering::Relaxed)
    }

    /// Call `wake` each time the window comes back into sight.
    pub fn on_return(&self, wake: Wake) {
        self.wakes.lock().unwrap_or_else(|p| p.into_inner()).push(wake);
    }

    /// True when that is a change.
    pub fn set(&self, seen: bool) -> bool {
        let was = self.seen.swap(seen, Ordering::Relaxed);
        if !was && seen {
            self.wakes.lock().unwrap_or_else(|p| p.into_inner()).iter().for_each(|w| w());
        }
        was != seen
    }

    /// `usual` while the window can be seen, else `hidden` (never faster).
    pub fn every(&self, usual: Duration, hidden: Duration) -> Duration {
        if self.seen() { usual } else { hidden.max(usual) }
    }
}

impl Default for Pace {
    fn default() -> Pace {
        Pace::new()
    }
}

/// The app's one window.
pub fn window() -> &'static Pace {
    static P: Pace = Pace::new();
    &P
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;
    use std::sync::Arc;

    #[test]
    fn a_window_out_of_sight_slows_the_feeds_and_its_return_wakes_them_once() {
        let p = Pace::new();
        let n = Arc::new(AtomicU32::new(0));
        let m = n.clone();
        p.on_return(Box::new(move || { m.fetch_add(1, Ordering::Relaxed); }));
        let (fast, slow) = (Duration::from_secs(1), Duration::from_secs(5));
        assert_eq!(p.every(fast, slow), fast, "seen until told otherwise");
        p.set(true);
        assert_eq!(n.load(Ordering::Relaxed), 0, "it never left");
        p.set(false);
        assert_eq!(p.every(fast, slow), slow);
        assert_eq!(p.every(slow, fast), slow, "hidden is never the faster pace");
        p.set(true);
        p.set(true);
        assert_eq!((n.load(Ordering::Relaxed), p.every(fast, slow)), (1, fast));
    }

    #[test]
    fn a_hidden_wall_still_matches_the_hooks_lines() {
        // A change is seen up to one tick late, plus the truth probe's 3 s.
        assert!(WALL_HIDDEN.as_millis() as u64 + 3_000 < crate::views::GAP_MATCH_MS);
    }
}
