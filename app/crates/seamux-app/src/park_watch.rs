//! The park watcher: closes a parked worktree's workspaces once their turns
//! end (park.rs). Every few seconds it reads tucked.json; only a pending
//! park costs a look at the backend. A park that cannot close any more (a
//! job started, a plan took the worktree) stays hidden, still running, and
//! a banner says why.

use std::sync::{Condvar, Mutex};
use std::time::Duration;

use seamux_app::park::{advance, Advance};
use seamux_app::tuck::{Park, Store};
use crate::rt::AppHandle;

/// How often a pending park checks whether its turns have ended.
pub const TICK: Duration = Duration::from_secs(4);
/// Safety fallback when no park is pending (woken immediately on tuck edits).
const IDLE: Duration = Duration::from_secs(300);

static WAKE: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());

/// Wake the park watcher (tucked.json changed).
pub fn poke() {
    let (m, cv) = &WAKE;
    *m.lock().unwrap_or_else(|p| p.into_inner()) = true;
    cv.notify_all();
}

fn nap(d: Duration) {
    let (m, cv) = &WAKE;
    let g = m.lock().unwrap_or_else(|p| p.into_inner());
    let (mut g, _) = cv.wait_timeout_while(g, d, |woke| !*woke).unwrap_or_else(|p| p.into_inner());
    *g = false;
}

/// Returns true while at least one park is still pending.
fn tick(app: &AppHandle, store: &Store) -> bool {
    let pending: Vec<_> = store.load().into_iter().filter(|e| e.park == Some(Park::Pending)).collect();
    if pending.is_empty() {
        return false;
    }
    let Some(live) = crew_core::workspaces::live_workspaces() else { return true };
    let records = crew_core::workspaces::agent_sessions();
    let mut changed = false;
    let mut still_waiting = false;
    for e in pending {
        match advance(store, &e, &live, records.as_deref(), true, &crate::tuck_app::on_wall) {
            Advance::Waiting => still_waiting = true,
            Advance::Closed => changed = true,
            Advance::Refused(why) => {
                changed = true;
                let name = if e.name.is_empty() { e.path.clone() } else { e.name.clone() };
                let (title, body) = (format!("{name} · not parked"), format!("It stays hidden, and what was not closed still runs: {why}. Bring it back to reopen the rest."));
                crew_core::notifications::record(crew_core::notifications::Entry {
                    ws: e.workspaces.first().cloned().unwrap_or_default(), kind: "park".into(),
                    title: title.clone(), body: body.clone(), shown: true, source: "app".into(), ..Default::default()
                });
                if !crate::rt::bridged_banner("park", &title, &body, serde_json::Value::Null) {
                    crate::notify_app::post_simple(app, &title, &body, None);
                }
            }
        }
    }
    if changed {
        crate::views_app::nudge();
    }
    still_waiting
}

/// The watcher's loop, started at launch on both backends.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        crew_core::macos::set_background_qos();
        let store = Store::live();
        loop {
            let waiting = tick(&app, &store);
            nap(if waiting { TICK } else { IDLE });
        }
    });
}
