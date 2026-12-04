//! `crew-listen`: retired. It followed cmux's workspace events to start
//! crew-sync; the seamux app's sync watcher runs crew-sync now. crew's bash
//! still calls it, so it prints one line saying so and exits 0.
//!
//! What stays is the shared throttle, `claim`, which the app's sync watcher
//! asks before it starts crew-sync.

use std::path::Path;
use std::sync::Mutex;

/// One reconcile at a time: every caller claims the same stamp.
static CLAIM: Mutex<()> = Mutex::new(());

fn disabled_at(state: &Path) -> bool {
    state.join("disabled").exists() || std::env::var("CREW_DISABLED").is_ok_and(|v| !v.is_empty())
}

/// The shared throttle allows another reconcile.
fn due_at(state: &Path, interval: i64) -> bool {
    let Ok(text) = std::fs::read_to_string(state.join("sync-stamp")) else { return true };
    let t = crate::pyval::py_strip(&text);
    let last = if t.is_empty() { Some(0) } else { crate::pyval::py_int(t) };
    match last {
        Some(last) => (crew_core::py::now() as i128 - last) >= interval as i128,
        None => true, // int() raised
    }
}

/// Claim the next reconcile: crew is on and the shared sync-stamp in `state`
/// is `interval` seconds old, then the stamp is moved to now. True when the
/// caller may start crew-sync. The app's sync watcher asks here; the Stop
/// hook's sync_maybe reads the same stamp.
pub fn claim(state: &Path, interval: i64) -> bool {
    let _g = CLAIM.lock().unwrap_or_else(|p| p.into_inner());
    if disabled_at(state) || !due_at(state, interval) {
        return false;
    }
    let _ = std::fs::create_dir_all(state);
    let _ = std::fs::write(state.join("sync-stamp"), (crew_core::py::now() as i64).to_string());
    true
}

/// The one line `crew-listen` prints now that it is retired.
pub const RETIRED: &str = "crew-listen followed cmux's events; the seamux app's sync runs instead";

pub fn main(_args: &[String]) -> i32 {
    println!("{RETIRED}");
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// A fresh state dir under the temp dir: never the person's ~/.cache (L8).
    fn state(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("crew-listen-claim-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn a_claim_moves_the_stamp_and_the_next_waits_out_the_interval() {
        let d = state("interval");
        assert!(claim(&d, 120), "no stamp yet: due");
        let stamp = std::fs::read_to_string(d.join("sync-stamp")).unwrap();
        assert!((crew_core::py::now() as i64 - stamp.trim().parse::<i64>().unwrap()).abs() <= 1);
        assert!(!claim(&d, 120), "stamped a moment ago");
        assert!(claim(&d, 0), "an interval of 0 never waits");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn an_old_or_unreadable_stamp_is_due() {
        let d = state("old");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("sync-stamp"), (crew_core::py::now() as i64 - 200).to_string()).unwrap();
        assert!(claim(&d, 120), "200s old against 120s");
        std::fs::write(d.join("sync-stamp"), "not a number").unwrap();
        assert!(claim(&d, 120), "int() raised: due, as the Python had it");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn crew_off_claims_nothing_and_leaves_the_stamp() {
        let d = state("off");
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("disabled"), "").unwrap();
        assert!(!claim(&d, 0));
        assert!(!d.join("sync-stamp").exists());
        let _ = std::fs::remove_dir_all(&d);
    }
}
