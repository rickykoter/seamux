//! `deep-plan status --json`'s rows, kept until a file they come from is
//! written. The engine starts node and prints every plan (about 0.25 s of
//! CPU), and the app's feed, the Wake and the board all ask for the rows over
//! and over, mostly with nothing changed.
//!
//! The stamp covers deep-plan's state, keys and sealed folders. Some of a row
//! comes from elsewhere (a check whose runner died, a worktree that went), so
//! an unchanged answer is still asked again after MAX_AGE.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

/// How long an answer is kept while no file moves.
pub const MAX_AGE: Duration = Duration::from_secs(30);

/// A stamp that moves whenever a file `keep` names is written, added or
/// removed: the newest change time among them, and their count. lookout and
/// deep-plan rewrite their files in place, so the folder's own time is not
/// enough. None when the folder cannot be read.
pub fn folder_stamp(folder: &Path, keep: fn(&str) -> bool) -> Option<u128> {
    let entries = std::fs::read_dir(folder).ok()?;
    let (mut newest, mut n) = (0u128, 0u128);
    for e in entries.flatten() {
        if !keep(&e.file_name().to_string_lossy()) {
            continue;
        }
        n += 1;
        let t = e.metadata().and_then(|m| m.modified()).ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
        newest = newest.max(t);
    }
    Some(newest.wrapping_mul(1_000_003).wrapping_add(n))
}

/// A stamp over every plan's sealed scenarios, verdicts and revisions, by
/// their files' times alone (never their contents); 0 with no sealed folder.
pub fn sealed_stamp(root: &Path) -> u128 {
    let Ok(entries) = std::fs::read_dir(root) else { return 0 };
    let mut acc = 0u128;
    for e in entries.flatten() {
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            let s = folder_stamp(&e.path(), |n| n == "scenarios.json" || n == "verdicts.json" || n == "revisions.json").unwrap_or(0);
            acc = acc.wrapping_mul(31).wrapping_add(s);
        }
    }
    acc
}

/// The folders a row comes from, as deep-plan resolves each: (state, keys, sealed).
pub fn folders() -> (PathBuf, PathBuf, PathBuf) {
    let folder = |var: &str, name: &str| {
        std::env::var_os(var).filter(|s| !s.is_empty()).map(PathBuf::from)
            .unwrap_or_else(|| crate::py::home().join(".claude/deep-plan").join(name))
    };
    (folder("DEEP_PLAN_STATE_DIR", "state"), folder("DEEP_PLAN_KEYS_DIR", "keys"), folder("DEEP_PLAN_SEALED_DIR", "sealed"))
}

/// The stamp over every folder a row comes from, each as deep-plan resolves
/// it; None (keep nothing) when its state folder cannot be read.
pub fn stamp() -> Option<u128> {
    let (state, keys, sealed) = folders();
    let state = folder_stamp(&state, |n| n.ends_with(".json"))?;
    let keys = folder_stamp(&keys, |n| n.ends_with(".spec.json"));
    let a = keys.map_or(state, |k| state.wrapping_mul(31).wrapping_add(k));
    Some(a.wrapping_mul(31).wrapping_add(sealed_stamp(&sealed)))
}

struct Kept {
    stamp: u128,
    at: Instant,
    rows: Vec<Value>,
}

/// One kept answer. `get` holds the lock while the engine runs, so callers
/// that ask together share one run.
pub struct Rows(Mutex<Option<Kept>>);

impl Rows {
    pub const fn new() -> Rows {
        Rows(Mutex::new(None))
    }

    /// The kept rows while `stamp` has not moved and they are under
    /// `max_age`; else `run`'s. A failure is never kept.
    pub fn get(&self, stamp: impl Fn() -> Option<u128>, max_age: Duration, run: impl Fn() -> Result<Vec<Value>, String>) -> Result<Vec<Value>, String> {
        let mut kept = self.0.lock().unwrap_or_else(|p| p.into_inner());
        // Read before the run: a write during it moves the next stamp.
        let now = stamp();
        if let (Some(k), Some(s)) = (kept.as_ref(), now) {
            if k.stamp == s && k.at.elapsed() < max_age {
                return Ok(k.rows.clone());
            }
        }
        let rows = run()?;
        *kept = now.map(|stamp| Kept { stamp, at: Instant::now(), rows: rows.clone() });
        Ok(rows)
    }
}

impl Default for Rows {
    fn default() -> Rows {
        Rows::new()
    }
}

/// `deep-plan status --json`, run by `node` through the engine crew resolves.
fn run(node: &str) -> Result<Vec<Value>, String> {
    let script = crate::dp_engine::script();
    let (code, out, err) = crate::py::run(node, &[&script.to_string_lossy(), "status", "--json"], Duration::from_secs(15))
        .ok_or("deep-plan status did not run (no node, or it timed out)")?;
    if code != 0 {
        return Err(format!("deep-plan status failed: {}", err.trim().lines().last().unwrap_or("")));
    }
    match serde_json::from_str::<Value>(&out) {
        Ok(Value::Array(rows)) => Ok(rows),
        _ => Err("deep-plan status printed no plans".into()),
    }
}

/// Every open plan's row, from this process's kept answer.
pub fn rows(node: &str) -> Result<Vec<Value>, String> {
    static ROWS: Rows = Rows::new();
    ROWS.get(stamp, MAX_AGE, || run(node))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn counted(r: &Rows, stamp: Option<u128>, age: Duration, n: &Cell<u32>) -> Vec<Value> {
        r.get(|| stamp, age, || { n.set(n.get() + 1); Ok(vec![n.get().into()]) }).unwrap()
    }

    #[test]
    fn rows_are_kept_until_the_stamp_moves_or_they_grow_old() {
        let (r, n, age) = (Rows::new(), Cell::new(0), Duration::from_secs(60));
        assert_eq!(counted(&r, Some(1), age, &n), counted(&r, Some(1), age, &n));
        assert_eq!(n.get(), 1, "an unchanged stamp asks once");
        counted(&r, Some(2), age, &n);
        assert_eq!(n.get(), 2, "a moved stamp asks again");
        counted(&r, Some(2), Duration::ZERO, &n);
        assert_eq!(n.get(), 3, "an old answer is asked again");
    }

    #[test]
    fn no_stamp_and_no_failure_is_kept() {
        let (r, n, age) = (Rows::new(), Cell::new(0), Duration::from_secs(60));
        counted(&r, None, age, &n);
        counted(&r, None, age, &n);
        assert_eq!(n.get(), 2, "an unreadable folder keeps nothing");
        counted(&r, Some(1), age, &n);
        assert!(r.get(|| Some(2), age, || Err("no node".into())).is_err(), "a failure is said, not papered over with old rows");
        counted(&r, Some(2), age, &n);
        assert_eq!(n.get(), 4, "and the next ask runs");
    }
}
