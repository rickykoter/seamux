//! The park watcher: closes a parked worktree's workspaces once their turns
//! end (park.rs). Every few seconds it reads tucked.json; only a pending
//! park costs a look at the backend. A park that cannot close any more (a
//! job started, a plan took the worktree) stays hidden, still running, and
//! a banner says why.

use std::time::Duration;

use seamux_app::park::{advance, Advance};
use seamux_app::tuck::{Park, Store};
use crate::rt::AppHandle;
use tauri_plugin_notification::NotificationExt;

/// How often tucked.json is read for a pending park.
pub const TICK: Duration = Duration::from_secs(4);

fn tick(app: &AppHandle, store: &Store) {
    let pending: Vec<_> = store.load().into_iter().filter(|e| e.park == Some(Park::Pending)).collect();
    if pending.is_empty() {
        return;
    }
    let Some(live) = crew_core::workspaces::live_workspaces() else { return };
    let records = crew_core::workspaces::agent_sessions();
    let mut changed = false;
    for e in pending {
        match advance(store, &e, &live, records.as_deref(), true, &crate::tuck_app::on_wall) {
            Advance::Waiting => {}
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
                    let _ = app.notification().builder().title(&title).body(&body).show();
                }
            }
        }
    }
    if changed {
        crate::views_app::nudge();
    }
}

/// The watcher's loop, started at launch on both backends.
pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let store = Store::live();
        loop {
            std::thread::sleep(TICK);
            tick(&app, &store);
        }
    });
}
